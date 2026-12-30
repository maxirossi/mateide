// The native-terminal mode: agents, skills and a hook installed into one project, and the state the hook keeps there.
// Nothing outside the project is touched and nothing that already exists is overwritten.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AGENTS } from "../autonomous/agents.ts";

const WRITE = "Read, Glob, Grep, Edit, Write, Bash";
const RUN = "Read, Glob, Grep, Bash";
const READ = "Read, Glob, Grep";
/** No profile gets the Agent tool: only the main session delegates. */
const TOOLS: Record<string, string> = {
  "mate-developer": WRITE, "mate-backend": WRITE, "mate-frontend": WRITE, "mate-database": WRITE, "mate-documentation": WRITE,
  "mate-qa": RUN, "mate-debugger": RUN, "mate-planner": READ, "mate-architect": READ, "mate-reviewer": READ, "mate-validator": RUN,
};

const agentFile = (id: string, description: string, prompt: string) =>
  `---\nname: ${id}\ndescription: ${JSON.stringify(description)}\ntools: ${TOOLS[id]}\n---\n\n${prompt.split("\n\nMateIDE rules.")[0]}\n\nReport what you changed and what you verified. Do not claim more than you ran.\n`;

const HOOK = 'node "${CLAUDE_PROJECT_DIR}/.claude/hooks/mate-hook.mjs"';
const EVENTS: [string, string | null][] = [["UserPromptSubmit", null], ["PreToolUse", "Agent|Task"], ["PostToolUse", "Agent|Task"], ["Stop", null], ["StopFailure", null], ["SessionEnd", null], ["SubagentStop", null], ["Notification", null]];

/** Earlier versions of MateIDE's own files: a copy nobody edited is brought up to date, anything else is left alone. */
const OUTDATED = new Set(["8e6eb61fec4cc1c2c322ff8d336ab448dd87abc96cd7ffa26dd51181fab54ede", "969aef900e4869406fe9bfd34ac3eb8a7fc3d212ff6f4f6c921db796f44a7f6e",
  "7c940f631da385f5f9914a29b96bf0baaf5a847fced4a93553e68c5eee293788", "74d5e0b8ba967712b10505dbd2f0f3b3ccec87ab174f40c1ad087da54052ce0a", "4c7a2f918370549aee7ae6ef0c24e844cdf3ed3c0009ff0c525d857045ead515"]);

export type InstallResult = { ok: true; created: string[]; kept: string[] } | { ok: false; error: string };

export function installNative(root: string, templates: string): InstallResult {
  const base = realpathSync(root);
  // A link inside the project must not let the installer write somewhere else.
  for (const path of [".claude", ".claude/agents", ".claude/skills", ".claude/hooks", ".claude/settings.json"]) {
    const full = join(base, path);
    if (existsSync(full) && !realpathSync(full).startsWith(base + sep)) return { ok: false, error: `${path} points outside the project.` };
  }
  const settingsFile = join(base, ".claude", "settings.json");
  let settings: { hooks?: Record<string, { matcher?: string; hooks: { type: string; command: string }[] }[]> };
  try {
    settings = existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, "utf8")) : {};
  } catch {
    return { ok: false, error: ".claude/settings.json is not valid JSON; it was left as it is." };
  }

  const created: string[] = [];
  const kept: string[] = [];
  const put = (path: string, content: string) => {
    const full = join(base, path);
    if (existsSync(full)) {
      if (!OUTDATED.has(createHash("sha256").update(readFileSync(full)).digest("hex"))) return void kept.push(path);
      writeFileSync(full, content);
      return void created.push(path);
    }
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, { flag: "wx" });
    created.push(path);
  };
  for (const a of AGENTS) if (a.enabled && TOOLS[a.id]) put(`.claude/agents/${a.id}.md`, agentFile(a.id, a.description, a.systemPrompt));
  for (const skill of ["mate-start", "mate-resume"]) put(`.claude/skills/${skill}/SKILL.md`, readFileSync(join(templates, `${skill}.md`), "utf8"));
  put(".claude/hooks/mate-hook.mjs", readFileSync(join(templates, "mate-hook.mjs"), "utf8"));

  const hooks = (settings.hooks ??= {});
  let changed = false;
  for (const [event, matcher] of EVENTS) {
    const groups = (hooks[event] ??= []);
    if (groups.some((g) => g.hooks?.some((h) => h.command === HOOK))) continue;
    groups.push({ ...(matcher && { matcher }), hooks: [{ type: "command", command: HOOK }] });
    changed = true;
  }
  if (changed) {
    mkdirSync(dirname(settingsFile), { recursive: true });
    writeFileSync(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
    created.push(".claude/settings.json (hooks)");
  }
  return { ok: true, created, kept };
}

export interface NativeRun {
  id: number; requirement: string; status: "running" | "paused" | "paused_usage_limit" | "interrupted" | "cancelled" | "finished"; reason: string | null;
  lastAgent: string | null; updatedAt: string; done: number; total: number; delegations: number;
}
/** `agents`: the project already has MateIDE's agent profiles, even if the skills and the hook are missing. */
export interface NativeState { installed: boolean; agents: boolean; runs: NativeRun[] }

export function nativeState(root: string): NativeState {
  const installed = existsSync(join(root, ".claude", "skills", "mate-start", "SKILL.md")) && existsSync(join(root, ".claude", "hooks", "mate-hook.mjs"));
  const agents = AGENTS.some((a) => TOOLS[a.id] && existsSync(join(root, ".claude", "agents", `${a.id}.md`)));
  const file = join(root, ".mateide", "native", "state.sqlite");
  if (!existsSync(file)) return { installed, agents, runs: [] };
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare("SELECT r.*, (SELECT COUNT(*) FROM delegations d WHERE d.run_id = r.id) AS n FROM runs r ORDER BY r.id DESC LIMIT 10").all() as Record<string, unknown>[];
    const text = (v: unknown) => (typeof v === "string" ? v : null);
    return {
      installed,
      agents,
      runs: rows.map((r) => ({
        id: Number(r.id), requirement: String(r.requirement).slice(0, 300), status: String(r.status) as NativeRun["status"], reason: text(r.reason),
        lastAgent: text(r.last_agent), updatedAt: String(r.updated_at), delegations: Number(r.n),
        done: (text(r.plan)?.match(/- \[x\]/gi) ?? []).length, total: (text(r.plan)?.match(/- \[[ x]\]/gi) ?? []).length,
      })),
    };
  } catch {
    return { installed, agents, runs: [] };
  } finally {
    db?.close();
  }
}
