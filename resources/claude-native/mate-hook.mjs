#!/usr/bin/env node
// MateIDE hook for Claude Code (installed in .claude/hooks/): keeps the state of each /mate-start loop in
// .mateide/native/state.sqlite, keeps every run's plan, events and result apart (.mateide/runs/<run-id>/), stops new
// delegations when the quota runs out or a pause was asked for, and refuses to run a loop with variables that would bill
// something other than the subscription. It never calls a model and never changes settings.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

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
db.exec(`PRAGMA busy_timeout = 3000;
  CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY, session_id TEXT, requirement TEXT NOT NULL, status TEXT NOT NULL,
    reason TEXT, last_agent TEXT, plan TEXT, started_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS delegations (id TEXT PRIMARY KEY, run_id INTEGER NOT NULL, agent TEXT NOT NULL, task TEXT NOT NULL,
    status TEXT NOT NULL, result TEXT, started_at TEXT NOT NULL, ended_at TEXT);`);

// Columns added after the first version of this database.
db.exec(`CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_key TEXT NOT NULL, at TEXT NOT NULL, type TEXT NOT NULL,
    agent TEXT, task TEXT, detail TEXT, dedup TEXT UNIQUE);
  CREATE TABLE IF NOT EXISTS run_sessions (run_key TEXT NOT NULL, session_id TEXT NOT NULL, kind TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (run_key, session_id));
  CREATE TABLE IF NOT EXISTS plan_versions (run_key TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL, author TEXT NOT NULL, changes TEXT,
    at TEXT NOT NULL, PRIMARY KEY (run_key, version));`);
for (const column of ["runs ADD COLUMN waiting TEXT", "runs ADD COLUMN run_key TEXT", "delegations ADD COLUMN agent_id TEXT", "runs ADD COLUMN isolated INTEGER",
  "runs ADD COLUMN pause_requested_at TEXT", "runs ADD COLUMN paused_at TEXT", "runs ADD COLUMN pid INTEGER", "runs ADD COLUMN pid_start TEXT", "runs ADD COLUMN branch TEXT"]) {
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
  const all = { ...fields, plan: plan(run) ?? run.plan, updated_at: now };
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
  const { pid, pid_start } = claudeProcess();
  db.prepare("INSERT INTO runs (session_id, requirement, status, run_key, isolated, pid, pid_start, branch, started_at, updated_at) VALUES (?,?,'running',?,?,?,?,?,?,?)")
    .run(session, requirement, key, isolated, pid, pid_start, branch(), now, now);
  link(key, "start");
  record(key, "run.started", { id: key });
};

if (name === "UserPromptSubmit" && command?.[1] === "mate-start") {
  // A new start replaces whatever this session had open: it must not stay "running" forever.
  for (const old of db.prepare("SELECT * FROM runs WHERE session_id = ? AND status IN ('running', 'paused')").all(session)) {
    db.prepare("UPDATE delegations SET status = 'cancelled', ended_at = ? WHERE status = 'running' AND run_id = ?").run(now, old.id);
    db.prepare("UPDATE runs SET status = 'cancelled', reason = 'replaced by a new /mate-start', updated_at = ? WHERE id = ?").run(now, old.id);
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
    set(run, { session_id: session, status: "running", reason: null, waiting: null, pause_requested_at: null, paused_at: null, ...claudeProcess() });
    link(key, "resume");
    record(key, "run.resumed", { id: `${session}:${now}` });
    announce(key, `${version(run) ? ` Resume from plan version ${version(run)}.` : ""}${extra}`);
  }
} else {
  let run = mine();
  // The prompt did not reach this hook as typed: the delegation is recorded, but nothing says which plan it follows.
  if (!run && name === "PreToolUse" && /^mate-/.test(event.tool_input?.subagent_type ?? "")) {
    const key = newKey();
    start("", key, 0);
    announce(key);
    run = mine();
  }
  if (!run) process.exit(0);
  const tool = event.tool_input ?? {};
  const delegation = String(event.tool_use_id ?? "");
  const task = (d) => /^\s*(T\d+)\b/.exec(d ?? "")?.[1] ?? null;
  const ofDelegation = (row) => row && { agent: row.agent, task: task(row.task), detail: row.task, id: row.id };
  const pause = () => {
    set(run, { status: "paused", paused_at: now, waiting: null });
    record(run.run_key, "run.paused", { id: run.pause_requested_at });
  };
  if (name === "Notification") {
    const kind = String(event.notification_type ?? "");
    const waiting = kind === "permission_prompt" || kind === "elicitation_dialog" ? "permission" : kind === "idle_prompt" ? "input" : null;
    if (waiting) {
      set(run, { waiting });
      record(run.run_key, "run.waiting", { detail: waiting, id: `${waiting}:${now.slice(0, 16)}` });
    }
  } else if (name === "UserPromptSubmit") {
    set(run, { waiting: null });
    record(run.run_key, "turn.started", { id: `${session}:${now}` });
  } else if (name === "SubagentStop") {
    const row = db.prepare("SELECT * FROM delegations WHERE run_id = ? AND agent_id = ?").get(run.id, String(event.agent_id ?? ""));
    db.prepare("UPDATE delegations SET status = 'done', result = ?, ended_at = ? WHERE run_id = ? AND agent_id = ?").run(clip(event.last_assistant_message, 2000), now, run.id, String(event.agent_id ?? ""));
    if (row) record(run.run_key, "delegation.finished", ofDelegation(row));
    set(run, {});
  } else if (name === "PreToolUse") {
    const why = run.status === "paused_usage_limit" ? "PAUSED_USAGE_LIMIT: no new delegations. Run /mate-resume after the quota renews."
      : run.status === "paused" || run.pause_requested_at ? `PAUSE requested in MateIDE: no new delegations. Stop now and end your turn; the person continues with /mate-resume ${run.run_key}.`
      : null;
    if (why) {
      record(run.run_key, "delegation.denied", { agent: clip(tool.subagent_type, 80), task: task(tool.description), detail: clip(tool.description, 200), id: delegation });
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: why } }));
    } else {
      db.prepare("INSERT OR IGNORE INTO delegations (id, run_id, agent, task, status, started_at) VALUES (?,?,?,?,'running',?)").run(delegation, run.id, clip(tool.subagent_type, 80), clip(tool.description, 200), now);
      record(run.run_key, "delegation.started", { agent: clip(tool.subagent_type, 80), task: task(tool.description), detail: clip(tool.description, 200), id: delegation });
      set(run, { last_agent: clip(tool.subagent_type, 80), waiting: null });
    }
  } else if (name === "PostToolUse") {
    // A background launch answers at once: that agent ends at its SubagentStop, not here.
    const reply = event.tool_response ?? {};
    if (reply.status === "async_launched") db.prepare("UPDATE delegations SET agent_id = ? WHERE id = ?").run(clip(reply.agentId, 80), delegation);
    else {
      db.prepare("UPDATE delegations SET status = 'done', result = ?, ended_at = ? WHERE id = ?").run(clip(reply, 2000), now, delegation);
      const row = db.prepare("SELECT * FROM delegations WHERE id = ?").get(delegation);
      if (row) record(run.run_key, "delegation.finished", ofDelegation(row));
    }
    set(run, { waiting: null });
  } else if (name === "StopFailure") {
    const why = clip(event.error ?? event.matcher ?? "api_error", 80);
    const quota = /rate_limit|billing/.test(why);
    if (quota) set(run, { status: "paused_usage_limit", reason: clip(event.error_details ?? event.last_assistant_message ?? why, 400) });
    else set(run, { status: "interrupted", reason: why });
    db.prepare("UPDATE delegations SET status = 'interrupted', ended_at = ? WHERE run_id = ? AND status = 'running'").run(now, run.id);
    record(run.run_key, quota ? "run.usage_limit" : "run.interrupted", { detail: why, id: `${session}:${now}` });
    if (!quota) close(run, "partial", `Interrupted: ${why}.`);
  } else if (name === "Stop") {
    const text = plan(run);
    // Work still in the background means the turn ended, not the loop.
    const busy = (Array.isArray(event.background_tasks) && event.background_tasks.length > 0) || running(run);
    const done = !busy && !!text && /^\s*- \[x\]/im.test(text) && !/^\s*- \[ \]/m.test(text);
    if (!busy) record(run.run_key, "turn.ended", { id: `${session}:${now}` });
    if (run.status !== "running") set(run, {});
    else if (done) {
      set(run, { status: "finished", pause_requested_at: null });
      record(run.run_key, "run.finished", { id: run.run_key });
      // The orchestrator writes result.json before ending; if it did not, the run is still closed, and says so.
      close(run, "partial", "The orchestrator ended without writing result.json.");
    } else if (run.pause_requested_at && !busy) pause();
    else set(run, {});
  } else if (name === "SessionEnd" && run.status === "running") {
    if (run.pause_requested_at && !running(run)) pause();
    else {
      db.prepare("UPDATE delegations SET status = 'interrupted', ended_at = ? WHERE run_id = ? AND status = 'running'").run(now, run.id);
      set(run, { status: "interrupted", reason: "session ended" });
      record(run.run_key, "run.interrupted", { detail: "session ended", id: `${session}:${now}` });
      close(run, "partial", "Interrupted: the Claude Code session ended.");
    }
  }
}
db.close();
