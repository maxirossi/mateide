#!/usr/bin/env node
// MateIDE hook for Claude Code (installed in .claude/hooks/): keeps the state of a /mate-start loop in
// .mateide/native/state.sqlite, stops new delegations when the plan runs out, and refuses to run a loop with variables
// that would bill something other than the subscription. It never calls a model and never changes settings.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
for (const column of ["runs ADD COLUMN waiting TEXT", "runs ADD COLUMN run_key TEXT", "delegations ADD COLUMN agent_id TEXT"]) {
  try {
    db.exec(`ALTER TABLE ${column}`);
  } catch {
    /* already there */
  }
}

const now = new Date().toISOString();
const clip = (v, n) => String(typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v)).slice(0, n);
const plan = () => {
  try {
    return readFileSync(join(dir, "plan.md"), "utf8").slice(0, 20_000);
  } catch {
    return null;
  }
};
const set = (run, fields) => {
  const all = { ...fields, plan: plan() ?? run.plan, updated_at: now };
  db.prepare(`UPDATE runs SET ${Object.keys(all).map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...Object.values(all), run.id);
};
const mine = () => db.prepare("SELECT * FROM runs WHERE session_id = ? ORDER BY id DESC LIMIT 1").get(event.session_id ?? "");
const open = () => db.prepare("SELECT * FROM runs WHERE status != 'finished' ORDER BY id DESC LIMIT 1").get();

// The folder of a run, and the line that tells Claude where its result goes (this hook's output joins the context).
const announce = (key) => {
  mkdirSync(join(root, ".mateide", "runs", key), { recursive: true });
  const ignore = join(root, ".mateide", "runs", ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
  process.stdout.write(`MateIDE run id: ${key}. When the loop ends, write its result to .mateide/runs/${key}/result.json.\n`);
};
const newKey = () => `${now.replace(/\D/g, "").slice(0, 14)}-${String(event.session_id ?? "").replace(/\W/g, "").slice(0, 8) || "run"}`;

if (name === "UserPromptSubmit" && command?.[1] === "mate-start") {
  // A new start replaces whatever this session had open: it must not stay "running" forever.
  db.prepare("UPDATE delegations SET status = 'cancelled', ended_at = ? WHERE status = 'running' AND run_id IN (SELECT id FROM runs WHERE session_id = ? AND status = 'running')").run(now, event.session_id ?? "");
  db.prepare("UPDATE runs SET status = 'cancelled', reason = 'replaced by a new /mate-start', updated_at = ? WHERE session_id = ? AND status = 'running'").run(now, event.session_id ?? "");
  const key = newKey();
  db.prepare("INSERT INTO runs (session_id, requirement, status, run_key, started_at, updated_at) VALUES (?,?,'running',?,?,?)").run(event.session_id ?? "", clip(command[2].trim(), 4000), key, now, now);
  announce(key);
} else if (name === "UserPromptSubmit" && command?.[1] === "mate-resume") {
  const run = open();
  if (run) {
    const key = run.run_key || newKey();
    set(run, { session_id: event.session_id ?? "", status: "running", reason: null, waiting: null, run_key: key });
    announce(key);
  }
} else {
  let run = mine();
  // In case the prompt did not reach this hook as typed: a delegation with a saved plan is a loop too.
  if (!run && name === "PreToolUse" && /^mate-/.test(event.tool_input?.subagent_type ?? "") && plan()) {
    db.prepare("INSERT INTO runs (session_id, requirement, status, started_at, updated_at) VALUES (?,?,'running',?,?)").run(event.session_id ?? "", clip(plan(), 300), now, now);
    run = mine();
  }
  if (!run) process.exit(0);
  const tool = event.tool_input ?? {};
  const delegation = String(event.tool_use_id ?? "");
  if (name === "Notification") {
    const kind = String(event.notification_type ?? "");
    const waiting = kind === "permission_prompt" || kind === "elicitation_dialog" ? "permission" : kind === "idle_prompt" ? "input" : null;
    if (waiting) set(run, { waiting });
  } else if (name === "UserPromptSubmit") {
    set(run, { waiting: null });
  } else if (name === "SubagentStop") {
    db.prepare("UPDATE delegations SET status = 'done', result = ?, ended_at = ? WHERE run_id = ? AND agent_id = ?").run(clip(event.last_assistant_message, 2000), now, run.id, String(event.agent_id ?? ""));
    set(run, {});
  } else if (name === "PreToolUse") {
    if (run.status === "paused_usage_limit") {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "PAUSED_USAGE_LIMIT: no new delegations. Run /mate-resume after the quota renews." } }));
    } else {
      db.prepare("INSERT OR REPLACE INTO delegations (id, run_id, agent, task, status, started_at) VALUES (?,?,?,?,'running',?)").run(delegation, run.id, clip(tool.subagent_type, 80), clip(tool.description, 200), now);
      set(run, { last_agent: clip(tool.subagent_type, 80), waiting: null });
    }
  } else if (name === "PostToolUse") {
    // A background launch answers at once: that agent ends at its SubagentStop, not here.
    const reply = event.tool_response ?? {};
    if (reply.status === "async_launched") db.prepare("UPDATE delegations SET agent_id = ? WHERE id = ?").run(clip(reply.agentId, 80), delegation);
    else db.prepare("UPDATE delegations SET status = 'done', result = ?, ended_at = ? WHERE id = ?").run(clip(reply, 2000), now, delegation);
    set(run, { waiting: null });
  } else if (name === "StopFailure") {
    const why = clip(event.error ?? event.matcher ?? "api_error", 80);
    if (/rate_limit|billing/.test(why)) set(run, { status: "paused_usage_limit", reason: clip(event.error_details ?? event.last_assistant_message ?? why, 400) });
    else set(run, { status: "interrupted", reason: why });
    db.prepare("UPDATE delegations SET status = 'interrupted', ended_at = ? WHERE run_id = ? AND status = 'running'").run(now, run.id);
  } else if (name === "Stop") {
    const text = plan();
    // Work still in the background means the turn ended, not the loop.
    const busy = (Array.isArray(event.background_tasks) && event.background_tasks.length > 0) || db.prepare("SELECT 1 FROM delegations WHERE run_id = ? AND status = 'running'").get(run.id);
    const done = !busy && !!text && /- \[x\]/i.test(text) && !/- \[ \]/.test(text);
    if (run.status === "running") set(run, done ? { status: "finished" } : {});
  } else if (name === "SessionEnd" && run.status === "running") set(run, { status: "interrupted", reason: "session ended" });
}
db.close();
