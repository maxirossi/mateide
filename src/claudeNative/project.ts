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
/** The matcher of hooks older than protocol 2. They treat any tool they hear as a delegation, so they get no other. */
const LEGACY_TOOLS = "Agent|Task";
const TOOL_EVENTS = "Agent|Task|SendMessage";
const LEGACY_EVENTS: [string, string | null][] = [["UserPromptSubmit", null], ["PreToolUse", LEGACY_TOOLS], ["PostToolUse", LEGACY_TOOLS], ["Stop", null], ["StopFailure", null], ["SessionEnd", null], ["SubagentStop", null], ["Notification", null]];
const EVENTS: [string, string | null][] = [["UserPromptSubmit", null], ["PreToolUse", TOOL_EVENTS], ["PostToolUse", TOOL_EVENTS], ["PostToolUseFailure", TOOL_EVENTS], ["Stop", null], ["StopFailure", null], ["SessionEnd", null], ["SubagentStart", null], ["SubagentStop", null], ["Notification", null]];
const HOOK_FILES = ["mate-state.mjs", "mate-hook.mjs"];

/** Earlier versions of MateIDE's own files: a copy nobody edited is brought up to date, anything else is left alone. */
const OUTDATED = new Set(["8e6eb61fec4cc1c2c322ff8d336ab448dd87abc96cd7ffa26dd51181fab54ede", "969aef900e4869406fe9bfd34ac3eb8a7fc3d212ff6f4f6c921db796f44a7f6e",
  "fd1a45106036db71b5c70bc8be2a6b2e65a4c7375fe73f521d19ad835904bc81",
  // M5.2: the hook, its module and mate-start.
  "4112f1d085e35297f007e0371425e96e9b9f9dfbdef6732c18874e1b94eb3e4e", "73a9754833a085619ad790577516a1b4ca216d47a337b35c9e7ce30f70084735", "c753fb72071be9d51aa4a72115680639f710dac66b61d249a14714e238e6ef7a",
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
  // The module first: the new hook imports it.
  for (const file of HOOK_FILES) put(`.claude/hooks/${file}`, readFileSync(join(templates, file), "utf8"));
  // Messages are only sent to a hook that knows them. One the person edited keeps what it had.
  const current = HOOK_FILES.every((file) => readFileSync(join(base, ".claude", "hooks", file), "utf8") === readFileSync(join(templates, file), "utf8"));

  const hooks = (settings.hooks ??= {});
  let changed = false;
  for (const [event, matcher] of current ? EVENTS : LEGACY_EVENTS) {
    const groups = (hooks[event] ??= []);
    const group = groups.find((g) => g.hooks?.some((h) => h.command === HOOK));
    if (group) {
      // Only MateIDE's own earlier matcher is widened; a matcher the person wrote stays.
      if (!current || !matcher || group.matcher !== LEGACY_TOOLS) continue;
      if (group.hooks.length === 1) group.matcher = matcher;
      else {
        // Other commands share the group: they keep their matcher and ours moves to its own.
        group.hooks = group.hooks.filter((h) => h.command !== HOOK);
        groups.push({ matcher, hooks: [{ type: "command", command: HOOK }] });
      }
    } else groups.push({ ...(matcher && { matcher }), hooks: [{ type: "command", command: HOOK }] });
    changed = true;
  }
  if (changed) {
    mkdirSync(dirname(settingsFile), { recursive: true });
    writeFileSync(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);
    created.push(".claude/settings.json (hooks)");
  }
  return { ok: true, created, kept };
}

export type HookCoverage = "current" | "outdated" | "disabled" | "none";

/** Whether the project is set up so that every delegation and message reaches a hook of this protocol. Not that it did. */
export function hookCoverage(root: string): HookCoverage {
  const json = (path: string) => {
    try {
      return JSON.parse(readFileSync(join(root, path), "utf8")) as { disableAllHooks?: boolean; hooks?: Record<string, { matcher?: string; hooks?: { command?: string }[] }[]> };
    } catch {
      return null;
    }
  };
  const settings = json(".claude/settings.json");
  const mine = (event: string) => (settings?.hooks?.[event] ?? []).filter((g) => g.hooks?.some((h) => h.command === HOOK));
  if (!mine("PreToolUse").length) return "none";
  if (json(".claude/settings.local.json")?.disableAllHooks ?? settings?.disableAllHooks) return "disabled";
  let source = "";
  try {
    source = readFileSync(join(root, ".claude", "hooks", "mate-hook.mjs"), "utf8");
  } catch {
    return "none";
  }
  const covers = ["PreToolUse", "PostToolUse"].every((event) => mine(event).some((g) => !g.matcher || g.matcher === "*" || g.matcher.split("|").includes("SendMessage")));
  return covers && source.includes("MATEIDE_PROTOCOL = 2") && existsSync(join(root, ".claude", "hooks", "mate-state.mjs")) ? "current" : "outdated";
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
