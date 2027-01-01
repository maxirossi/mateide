// The runs of one project as the hook recorded them, and the only three things MateIDE changes there: asking for a pause,
// editing pending tasks while paused, and closing a run whose process is gone. No model is run and nothing is simulated.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pauseBlockers, type Blocker } from "../../resources/claude-native/mate-state.mjs";
import { hookCoverage, type HookCoverage } from "../claudeNative/project.ts";
import { redact } from "../decisions/redact.ts";
import type { SessionAnalysis } from "../lifecycle/analyze.ts";
import { parseResult, validate } from "../lifecycle/state.ts";
import { activeMs, editPlan, parsePlan, percent, type Criterion, type ExecEvent, type PlanChange, type PlanTask, type TaskEdit } from "./model.ts";

/** With no sign of life for this long, the screen says so. It says nothing about success or failure. */
export const SILENT_MS = 2 * 60_000;

export type RunStatus = "running" | "pause_requested" | "paused" | "paused_usage_limit" | "interrupted" | "cancelled" | "finished";
export interface RunSummary { key: string; requirement: string; status: RunStatus; startedAt: number; branch: string | null; ambiguous: boolean }
export interface AgentRow { id: string; agent: string; task: string; status: string; startedAt: number; endedAt: number | null }
export interface PlanVersion { version: number; author: string; at: number; changes: PlanChange[] }
export type Unavailable = "old_hook" | "ambiguous" | "not_running" | "not_paused" | "no_plan";
export interface Activation { id: string; tool: string; agent: string | null; recipient: "subagent" | "broadcast" | "other" | "ambiguous"; admission: string; activity: string; requestedAt: number | null; endedAt: number | null; endSource: string | null; outcome: string | null }
/** `observed` is a fact about this run; `configured` is only about the files in the project. */
export interface Coverage { state: "observed" | "configured" | "unknown"; setup: HookCoverage; ambiguousRecipient: boolean; errors: number }

export interface Snapshot {
  run: RunSummary & { reason: string | null; waiting: string | null; provider: string; sessions: string[] };
  controls: { pause: Unavailable | null; cancelPause: boolean; resume: boolean; edit: Unavailable | null };
  plan: { version: number; tasks: (PlanTask & { started: boolean })[]; criteria: Criterion[]; history: PlanVersion[] } | null;
  agents: AgentRow[];
  activations: Activation[];
  coverage: Coverage;
  pauseBlockers: Blocker[];
  events: ExecEvent[];
  lastSeq: number;
  metrics: {
    done: number; total: number | null; percent: number | null; activeMs: number | null; activeAgents: number | null; corrections: number | null;
    requirementsPassed: number | null; requirementsTotal: number | null; currentTask: string | null;
  };
  life: { lastEventAt: number | null; lastSignalAt: number | null; process: "alive" | "gone" | "unknown"; silent: boolean };
  approval: { approved: boolean; missing: string[] };
}

type Row = Record<string, unknown>;
export type AnalysisOf = (sessionId: string) => SessionAnalysis | null;

const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const ms = (v: unknown) => Date.parse(String(v)) || 0;
const KEY = /^[\w-]{1,80}$/;
const dbFile = (root: string) => join(root, ".mateide", "native", "state.sqlite");

function open<T>(root: string, write: boolean, fn: (db: DatabaseSync, current: boolean) => T): T | null {
  const file = dbFile(root);
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: !write });
  try {
    db.exec("PRAGMA busy_timeout = 3000");
    // A database written only by an earlier hook lacks what pausing and isolation need.
    const current = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'plan_versions'").get();
    return fn(db, current);
  } finally {
    db.close();
  }
}

/** The run's folder, refused if a link takes it out of the project. */
function runDir(root: string, key: string): string | null {
  if (!KEY.test(key)) return null;
  const dir = join(root, ".mateide", "runs", key);
  if (existsSync(dir) && !realpathSync(dir).startsWith(realpathSync(root) + sep)) return null;
  return dir;
}

const readText = (file: string | null): string | null => {
  try {
    return file ? readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
};

const keyOf = (r: Row) => str(r.run_key) ?? `legacy-${r.id}`;
const rows = (db: DatabaseSync) => db.prepare("SELECT * FROM runs ORDER BY id DESC LIMIT 50").all() as Row[];
const find = (db: DatabaseSync, key: string) => rows(db).find((r) => keyOf(r) === key);
const statusOf = (r: Row): RunStatus => (r.status === "running" && r.pause_requested_at ? "pause_requested" : (String(r.status) as RunStatus));
const summary = (r: Row): RunSummary => ({
  key: keyOf(r), requirement: redact(String(r.requirement ?? "").slice(0, 300)), status: statusOf(r), startedAt: ms(r.started_at), branch: str(r.branch), ambiguous: !r.isolated,
});

export function listRuns(root: string): RunSummary[] {
  return open(root, false, (db) => rows(db).map(summary)) ?? [];
}

function processState(r: Row): "alive" | "gone" | "unknown" {
  const pid = Number(r.pid);
  if (!pid || process.platform !== "linux") return "unknown";
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The start time tells this process from a later one with the same number.
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] === r.pid_start ? "alive" : "gone";
  } catch {
    return "gone";
  }
}

const insertEvent = (db: DatabaseSync, key: string, type: string, now: number, id: string, detail: string | null = null) =>
  db.prepare("INSERT OR IGNORE INTO events (run_key, at, type, detail, dedup) VALUES (?,?,?,?,?)").run(key, new Date(now).toISOString(), type, detail, `${type}:${id}`);

/** Versions the plan file if it changed since the last look, and returns the current version and text. */
function syncPlan(db: DatabaseSync, root: string, key: string, now: number): { version: number; content: string } | null {
  const content = readText(runDir(root, key) && join(runDir(root, key)!, "plan.md"))?.slice(0, 20_000) ?? null;
  const last = db.prepare("SELECT version, content FROM plan_versions WHERE run_key = ? ORDER BY version DESC LIMIT 1").get(key) as { version: number; content: string } | undefined;
  if (content === null) return last ?? null;
  if (last?.content === content) return last;
  const version = (last?.version ?? 0) + 1;
  db.prepare("INSERT OR IGNORE INTO plan_versions (run_key, version, content, author, at) VALUES (?,?,?,'orchestrator',?)").run(key, version, content, new Date(now).toISOString());
  return { version, content };
}

const startedTasks = (db: DatabaseSync, r: Row, tasks: PlanTask[]) => {
  const all = db.prepare("SELECT task FROM delegations WHERE run_id = ?").all(Number(r.id)) as { task: string }[];
  const ids = all.map((d) => /^\s*(T\d+)\b/.exec(d.task)?.[1]);
  const started = new Set(ids.filter((x): x is string => !!x));
  // A delegation that does not name its task may have been for the first pending one.
  const first = tasks.find((t) => !t.done);
  if (first && ids.some((x) => !x)) started.add(first.id);
  return started;
};

export function snapshot(root: string, key: string, sinceSeq: number, analysisOf: AnalysisOf, now = Date.now()): Snapshot | null {
  return open(root, true, (db, current) => {
    const r = find(db, key);
    if (!r) return null;
    const info = summary(r);
    const dir = runDir(root, key);
    const all = (current ? db.prepare("SELECT * FROM events WHERE run_key = ? ORDER BY seq").all(key) : []) as Row[];
    const links = (current ? db.prepare("SELECT session_id, at FROM run_sessions WHERE run_key = ? ORDER BY at").all(key) : []) as Row[];
    const sessions = links.length ? links.map((l) => String(l.session_id)) : [String(r.session_id)].filter(Boolean);
    const delegations = db.prepare("SELECT * FROM delegations WHERE run_id = ? ORDER BY started_at").all(Number(r.id)) as Row[];
    const tracked = Number(r.protocol) >= 2;
    const operations = (tracked ? db.prepare("SELECT * FROM operations WHERE run_id = ? ORDER BY requested_at").all(Number(r.id)) : []) as Row[];
    const reactivated = new Set(operations.filter((o) => o.activity === "open").map((o) => String(o.delegation_id)));

    // What this run did in each linked session. A session can hold several runs, so only its own stretch counts.
    const over = info.status === "finished" || info.status === "cancelled";
    const from = info.startedAt - 1000;
    const to = over ? ms(r.updated_at) + 60_000 : now;
    const next = (session: string, at: number) =>
      (current ? (db.prepare("SELECT MIN(at) AS at FROM run_sessions WHERE session_id = ? AND run_key != ? AND at > ?").get(session, key, new Date(at).toISOString()) as Row).at : null);
    const analyses = sessions.flatMap((id) => {
      const a = analysisOf(id);
      if (!a) return [];
      const until = next(id, info.startedAt);
      const end = until ? Math.min(to, ms(until)) : to;
      return [{ ...a, tests: a.tests.filter((t) => t.at >= from && t.at <= end), agents: a.agents.filter((x) => x.startedAt >= from && x.startedAt <= end), lastAt: Math.min(a.lastAt, end) }];
    });

    const recorded: ExecEvent[] = all.map((e) => ({
      id: `h${e.seq}`, seq: Number(e.seq), at: ms(e.at), type: String(e.type), agent: str(e.agent), task: str(e.task), // For these two the detail is the agent's internal id, kept to match recipients: it says nothing on screen.
      detail: e.detail && e.type !== "receiver.stopped" && e.type !== "activation.observed" ? redact(String(e.detail)) : null, evidence: null,
    }));
    const tests: ExecEvent[] = analyses.flatMap((a) => a.tests.map((t) => ({
      id: `test:${a.sessionId}:${t.at}:${t.runner}:${t.by}`, seq: 0, at: t.at, type: "tests.observed", agent: t.by, task: null, detail: `${t.passed}/${t.total}`, evidence: `${t.runner} · ${a.sessionId.slice(0, 8)}`,
    })));

    const lastEventAt = recorded.length || tests.length ? Math.max(...[...recorded, ...tests].map((e) => e.at)) : null;
    const signal = Math.max(lastEventAt ?? 0, ...analyses.map((a) => a.lastAt), ms(r.updated_at));
    const alive = processState(r);
    const live = info.status === "running" || info.status === "pause_requested";
    const silent = live && alive !== "alive" && now - signal > SILENT_MS;

    const versioned = current ? syncPlan(db, root, key, now) : null;
    const content = versioned?.content ?? str(r.plan);
    const parsed = content ? parsePlan(content) : null;
    const started = parsed ? startedTasks(db, r, parsed.tasks) : new Set<string>();
    const history = (current ? db.prepare("SELECT version, author, at, changes FROM plan_versions WHERE run_key = ? ORDER BY version DESC LIMIT 30").all(key) : []) as Row[];

    let result = null;
    let closedBy = "";
    try {
      const raw = JSON.parse(readText(dir && join(dir, "result.json")) ?? "null");
      result = parseResult(raw);
      closedBy = String(raw?.closedBy ?? "");
    } catch {
      /* not valid yet */
    }

    const done = parsed?.tasks.filter((t) => t.done).length ?? 0;
    const total = parsed?.tasks.length || null;
    const running = delegations.filter((d) => d.status === "running" || reactivated.has(String(d.id)));
    const setup = hookCoverage(root);
    const agentsSeen = analyses.flatMap((a) => a.agents);
    const tested = analyses.flatMap((a) => a.tests);
    // A correction counts once it is verified: a writer sent after a review answered, finished, with tests passing afterwards.
    const firstReview = Math.min(...agentsSeen.filter((x) => /review/.test(x.type) && x.spans.length).map((x) => x.spans[0][1]), Infinity);
    const corrections = agentsSeen.length
      ? agentsSeen.filter((x) => !/review|qa|validator|planner|architect/.test(x.type) && x.startedAt > firstReview && x.status === "completed" && tested.some((t) => t.at >= (x.endedAt ?? Infinity) && t.passed === t.total)).length
      : null;

    // All tasks checked is not approval: that needs a closed run whose result matches what was observed.
    const missing: string[] = [];
    if (info.status !== "finished") missing.push("la corrida no está cerrada");
    if (closedBy === "mateide") missing.push("el orquestador no escribió el resultado");
    const latest = analyses.at(-1);
    if (!latest) missing.push("no hay transcripción para verificar");
    else if (info.status === "finished" && closedBy !== "mateide") missing.push(...validate(latest, { done, total: total ?? 0, requirements: parsed?.criteria.length ?? 0 }, result).missing);
    if (result && (result.status !== "completed" || result.pendingIssues.length) && closedBy !== "mateide") missing.push("el resultado declara pendientes");

    const controls = {
      pause: (!current ? "old_hook" : info.ambiguous ? "ambiguous" : info.status !== "running" ? "not_running" : !tracked || setup !== "current" ? "old_hook" : null) as Unavailable | null,
      cancelPause: info.status === "pause_requested",
      resume: current && (info.status === "paused" || info.status === "paused_usage_limit" || info.status === "interrupted"),
      edit: (!current ? "old_hook" : info.ambiguous ? "ambiguous" : info.status !== "paused" ? "not_paused" : !total ? "no_plan" : null) as Unavailable | null,
    };

    return {
      run: { ...info, reason: str(r.reason) && redact(String(r.reason)), waiting: str(r.waiting), provider: "Claude Code CLI", sessions },
      controls,
      plan: parsed && {
        version: versioned?.version ?? 0,
        tasks: parsed.tasks.map((t) => ({ ...t, text: redact(t.text), started: started.has(t.id) })),
        criteria: parsed.criteria.map((c) => ({ ...c, text: redact(c.text) })),
        history: history.map((h) => ({ version: Number(h.version), author: String(h.author), at: ms(h.at), changes: h.changes ? (JSON.parse(String(h.changes)) as PlanChange[]) : [] })),
      },
      agents: delegations.map((d) => {
        const working = d.status === "running" || reactivated.has(String(d.id));
        return {
          id: String(d.id), agent: String(d.agent), task: redact(String(d.task)),
          status: working && (silent || alive === "gone") ? "unknown" : working ? "running" : String(d.status), startedAt: ms(d.started_at), endedAt: !working && d.ended_at ? ms(d.ended_at) : null,
        };
      }),
      activations: operations.map((o) => ({
        id: String(o.tool_use_id), tool: String(o.tool), agent: str(delegations.find((d) => d.id === o.delegation_id)?.agent), recipient: String(o.recipient_kind) as Activation["recipient"],
        admission: String(o.admission), activity: String(o.activity), requestedAt: o.requested_at ? ms(o.requested_at) : null, endedAt: o.ended_at ? ms(o.ended_at) : null, endSource: str(o.end_source), outcome: str(o.outcome),
      })),
      coverage: {
        state: tracked ? "observed" : setup === "current" ? "configured" : "unknown", setup,
        ambiguousRecipient: operations.some((o) => o.recipient_kind === "ambiguous" && o.admission !== "REJECTED" && o.admission !== "DENIED"),
        errors: (readText(join(root, ".mateide", "native", "hook-errors.log"))?.split("\n") ?? []).filter((l) => l && ms((/"at":"([^"]+)"/.exec(l) ?? [])[1]) >= info.startedAt).length,
      },
      pauseBlockers: tracked && info.status === "pause_requested" ? pauseBlockers(db, r) : [],
      events: [...recorded.filter((e) => e.seq > sinceSeq), ...tests],
      lastSeq: recorded.at(-1)?.seq ?? 0,
      metrics: {
        done, total, percent: percent(done, total ?? 0),
        activeMs: activeMs(recorded, live && !silent && alive !== "gone" ? now : signal),
        activeAgents: live && (silent || alive === "gone") ? null : live ? running.length : 0,
        corrections,
        requirementsPassed: parsed?.criteria.length ? parsed.criteria.filter((c) => c.passed).length : (result?.requirementsPassed ?? null),
        requirementsTotal: parsed?.criteria.length || (result?.requirementsTotal ?? null),
        currentTask: parsed && !over ? (() => {
          const id = running.map((d) => /^\s*(T\d+)\b/.exec(String(d.task))?.[1]).find(Boolean);
          const t = parsed.tasks.find((x) => x.id === id) ?? parsed.tasks.find((x) => !x.done);
          return t ? `${t.id} · ${redact(t.text)}` : null;
        })() : null,
      },
      life: { lastEventAt, lastSignalAt: signal || null, process: alive, silent },
      approval: { approved: !missing.length, missing },
    };
  });
}

export type ControlResult = { ok: true } | { ok: false; error: "unavailable" | "conflict" | "started" | "approved" | "invalid" | "unknown"; id?: string };

export function requestPause(root: string, key: string, now = Date.now()): ControlResult {
  // A hook that does not hear messages cannot hold them, so no pause is offered with it.
  if (hookCoverage(root) !== "current") return { ok: false, error: "unavailable" };
  return open(root, true, (db, current): ControlResult => {
    // The request and the check are one step: a hook cannot reserve a call in between.
    db.exec("BEGIN IMMEDIATE");
    try {
      const r = find(db, key);
      if (!current || !r || !r.isolated || r.status !== "running" || !(Number(r.protocol) >= 2)) {
        db.exec("COMMIT");
        return { ok: false, error: "unavailable" };
      }
      const at = new Date(now).toISOString();
      db.prepare("UPDATE runs SET pause_requested_at = COALESCE(pause_requested_at, ?), updated_at = ? WHERE id = ?").run(at, at, Number(r.id));
      insertEvent(db, key, "pause.requested", now, String(r.pause_requested_at ?? at));
      if (!pauseBlockers(db, r).length) {
        db.prepare("UPDATE runs SET status = 'paused', paused_at = ? WHERE id = ?").run(at, Number(r.id));
        insertEvent(db, key, "run.paused", now, String(r.pause_requested_at ?? at));
      }
      db.exec("COMMIT");
      return { ok: true };
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }) ?? { ok: false, error: "unavailable" };
}

export function cancelPause(root: string, key: string, now = Date.now()): ControlResult {
  return open(root, true, (db, current): ControlResult => {
    const r = find(db, key);
    if (!current || !r || r.status !== "running" || !r.pause_requested_at) return { ok: false, error: "unavailable" };
    db.prepare("UPDATE runs SET pause_requested_at = NULL WHERE id = ?").run(Number(r.id));
    insertEvent(db, key, "pause.cancelled", now, String(r.pause_requested_at));
    return { ok: true };
  }) ?? { ok: false, error: "unavailable" };
}

export function savePlan(root: string, key: string, expected: number, edits: TaskEdit[], confirmReplace: boolean, now = Date.now()): ControlResult {
  return open(root, true, (db, current): ControlResult => {
    const r = find(db, key);
    const dir = runDir(root, key);
    if (!current || !r || !r.isolated || r.status !== "paused" || !dir) return { ok: false, error: "unavailable" };
    db.exec("BEGIN IMMEDIATE");
    try {
      const plan = syncPlan(db, root, key, now);
      // The file may have changed since the screen read it: then what the person edited is not what is there.
      if (!plan || plan.version !== expected) {
        db.exec("COMMIT");
        return { ok: false, error: "conflict" };
      }
      const edited = editPlan(plan.content, edits, startedTasks(db, r, parsePlan(plan.content).tasks), confirmReplace);
      if (!edited.ok) {
        db.exec("COMMIT");
        return { ok: false, error: edited.code, id: edited.id };
      }
      if (edited.changes.length) {
        const at = new Date(now).toISOString();
        db.prepare("INSERT INTO plan_versions (run_key, version, content, author, changes, at) VALUES (?,?,?,'user',?,?)").run(key, expected + 1, edited.content, JSON.stringify(edited.changes), at);
        db.prepare("UPDATE runs SET plan = ?, updated_at = ? WHERE id = ?").run(edited.content, at, Number(r.id));
        insertEvent(db, key, "plan.edited", now, String(expected + 1), edited.changes.map((c) => `${c.id}${c.replacedBy ? `→${c.replacedBy}` : ""}`).join(", "));
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "plan.md.tmp"), edited.content);
        renameSync(join(dir, "plan.md.tmp"), join(dir, "plan.md"));
      }
      db.exec("COMMIT");
      return { ok: true };
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }) ?? { ok: false, error: "unavailable" };
}

/** Runs still marked as working whose Claude Code process is gone: closed as interrupted, once. */
export function reconcile(root: string, now = Date.now()): string[] {
  if (!existsSync(dbFile(root)) || !statSync(dbFile(root)).size) return [];
  const gone = open(root, false, (db, current) => (current ? rows(db).filter((r) => r.status === "running" && processState(r) === "gone") : [])) ?? [];
  if (!gone.length) return [];
  return open(root, true, (db) => gone.map((r) => {
    const key = keyOf(r);
    const at = new Date(now).toISOString();
    const why = "Interrupted: the Claude Code process is no longer running.";
    db.prepare("UPDATE runs SET status = 'interrupted', reason = 'process gone', updated_at = ? WHERE id = ? AND status = 'running'").run(at, Number(r.id));
    db.prepare("UPDATE delegations SET status = 'interrupted', ended_at = ? WHERE run_id = ? AND status = 'running'").run(at, Number(r.id));
    if (Number(r.protocol) >= 2) {
      db.prepare("UPDATE operations SET ended_at = ?, end_source = 'process_gone', activity = CASE activity WHEN 'open' THEN 'ended' ELSE activity END, admission = CASE admission WHEN 'PENDING' THEN 'UNKNOWN' ELSE admission END WHERE run_id = ? AND ended_at IS NULL").run(at, Number(r.id));
    }
    insertEvent(db, key, "run.interrupted", now, `gone:${r.pid}:${r.pid_start}`, "process gone");
    const dir = runDir(root, key);
    if (dir) {
      const criteria = parsePlan(readText(join(dir, "plan.md")) ?? "").criteria;
      mkdirSync(dir, { recursive: true });
      try {
        writeFileSync(join(dir, "result.json"), `${JSON.stringify({
          runId: key, project: basename(root), status: "partial", closedBy: "mateide", requirementsTotal: criteria.length,
          requirementsPassed: criteria.filter((c) => c.passed).length, testsExecuted: 0, testsPassed: 0, corrections: 0, agentsUsed: [],
          startedAt: r.started_at, finishedAt: at, summary: why, pendingIssues: [why],
        }, null, 2)}\n`, { flag: "wx" });
      } catch {
        /* already has one */
      }
    }
    return key;
  })) ?? [];
}
