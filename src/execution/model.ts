// What the Execution view shows, worked out from recorded data only. Pure functions: no files, no Electron.
// Anything that cannot be known is null, and the screen says "Sin datos".

export interface PlanTask { id: string; line: number; text: string; owner: string; done: boolean }
export interface Criterion { id: string; text: string; passed: boolean }
export interface Plan { tasks: PlanTask[]; criteria: Criterion[] }

const TASK = /^(\s*- \[([ xX])\]\s+(?:(T\d+)\s*[:.)-]\s*)?)(.*?)(\s*\(owner:\s*([^)]*)\))?\s*$/;
const CRITERION = /^\s*(?:[-*]\s*)?\**(AC\d+)\**\s*[:.)-]\s*(.*)$/;

export function parsePlan(content: string): Plan {
  const tasks: PlanTask[] = [];
  const criteria = new Map<string, Criterion>();
  content.split("\n").forEach((raw, line) => {
    const m = TASK.exec(raw);
    if (m) return void tasks.push({ id: m[3] ?? `#${tasks.length + 1}`, line, text: m[4], owner: m[6]?.trim() ?? "", done: m[2] !== " " });
    const c = CRITERION.exec(raw);
    if (c && !criteria.has(c[1])) criteria.set(c[1], { id: c[1], text: c[2].replace(/\s*(✓|✅)\s*/g, " ").trim(), passed: /✓|✅/.test(raw) });
  });
  return { tasks, criteria: [...criteria.values()] };
}

export interface TaskEdit { id: string; text: string }
export interface PlanChange { id: string; from: string; to: string; replacedBy: string | null }
export type EditResult = { ok: true; content: string; changes: PlanChange[] } | { ok: false; code: "unknown" | "approved" | "invalid" | "started"; id: string };

/**
 * Rewrites the text of pending tasks and nothing else: criteria, approved tasks and every other line stay as they are.
 * A task already started is only redefined on request, and gets a new id so the old work is not taken as the new one.
 */
export function editPlan(content: string, edits: TaskEdit[], started: ReadonlySet<string>, confirmReplace: boolean): EditResult {
  const { tasks } = parsePlan(content);
  const lines = content.split("\n");
  const changes: PlanChange[] = [];
  let top = Math.max(0, ...[...content.matchAll(/\bT(\d+)\b/g)].map((m) => Number(m[1])), ...[...started].map((id) => Number(id.slice(1)) || 0));
  for (const edit of edits) {
    const task = tasks.find((x) => x.id === edit.id);
    if (!task) return { ok: false, code: "unknown", id: edit.id };
    const text = String(edit.text).trim();
    if (text === task.text) continue;
    if (task.done) return { ok: false, code: "approved", id: task.id };
    if (!text || text.length > 300 || /[\r\n]|\(owner:/.test(text)) return { ok: false, code: "invalid", id: task.id };
    const redo = started.has(task.id);
    if (redo && !confirmReplace) return { ok: false, code: "started", id: task.id };
    const replacedBy = redo ? `T${++top}` : null;
    const m = TASK.exec(lines[task.line])!;
    const id = replacedBy ?? (task.id.startsWith("#") ? "" : task.id);
    lines[task.line] = `${/^\s*- \[[ xX]\]\s+/.exec(lines[task.line])![0]}${id ? `${id}: ` : ""}${text}${m[5] ?? ""}`;
    changes.push({ id: task.id, from: task.text, to: text, replacedBy });
  }
  return { ok: true, content: lines.join("\n"), changes };
}

export interface ExecEvent { id: string; seq: number; at: number; type: string; agent: string | null; task: string | null; detail: string | null; evidence: string | null }

/** Adds what arrived to what was already shown: a repeated event is shown once, a late one takes its place in time. */
export function mergeEvents(shown: ExecEvent[], arrived: ExecEvent[]): ExecEvent[] {
  const byId = new Map(shown.map((e) => [e.id, e]));
  for (const e of arrived) byId.set(e.id, e);
  return [...byId.values()].sort((a, b) => a.at - b.at || a.seq - b.seq);
}

const BEGINS = new Set(["run.started", "run.resumed", "turn.started", "delegation.started"]);
const ENDS = new Set(["turn.ended", "run.paused", "run.interrupted", "run.usage_limit", "run.finished", "run.cancelled", "run.waiting"]);

/** Time the loop was working: pauses, waits for the person and closed turns do not count. `until` closes an open stretch. */
export function activeMs(events: ExecEvent[], until: number): number | null {
  let from: number | null = null;
  let total = 0;
  let seen = false;
  for (const e of [...events].sort((a, b) => a.at - b.at || a.seq - b.seq)) {
    if (BEGINS.has(e.type)) {
      from ??= e.at;
      seen = true;
    } else if (ENDS.has(e.type) && from !== null) {
      total += Math.max(0, e.at - from);
      from = null;
    }
  }
  return seen ? total + (from === null ? 0 : Math.max(0, until - from)) : null;
}

export const percent = (done: number, total: number): number | null => (total > 0 ? Math.floor((done / total) * 100) : null);
