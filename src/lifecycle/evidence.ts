// The evidence package of a run: what was asked, who did what, what was run and what came out. Only public text (no
// model reasoning, no tool output), only files of the project, with secrets and personal data blanked.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, sep } from "node:path";
import type { SessionAnalysis } from "./analyze.ts";
import type { Workflow } from "./manager.ts";
import { zip } from "./zip.ts";

const SECRETS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "<private-key>"],
  [/\b(sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[\w-]{10,}|AIza[\w-]{30,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,})/g, "<secret>"],
  [/\b(Bearer\s+)[\w.~+/-]{16,}=*/g, "$1<secret>"],
  [/\b((?:api[_-]?key|secret|token|password|passwd)["']?\s*[:=]\s*["']?)[^\s"',;<>(){}]{8,}/gi, "$1<secret>"],
  [/[\w.+-]+@[\w-]+\.[A-Za-z]{2,}[\w.]*/g, "<email>"],
];
const SKIP = /(^|\/)(\.env[^/]*|data|node_modules|__pycache__)(\/|$)|\.(db|sqlite|pem|key|p12)$/i;
const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function sanitizer(root: string): (text: string) => string {
  const rules: [RegExp, string][] = [
    [new RegExp(literal(root), "g"), "<project>"],
    [/\/tmp\/claude-[\w.-]+(\/[^\s"'`)]*)?/g, "<temp>"],
    [new RegExp(literal(homedir()), "g"), "~"],
    [new RegExp(`\\b${literal(userInfo().username)}\\b`, "g"), "<user>"],
    ...SECRETS,
  ];
  return (text) => rules.reduce((out, [re, to]) => out.replace(re, to), text);
}

const json = (v: unknown) => JSON.stringify(v, null, 2);
const iso = (at: number) => (at ? new Date(at).toISOString() : null);

export function evidenceFiles(w: Workflow, a: SessionAnalysis): { name: string; data: string }[] {
  const clean = sanitizer(w.root);
  const outside = (target: string) => (target.startsWith("/") && !target.startsWith(w.root + "/") ? "<outside the project>" : target);
  const read = (path: string) => {
    try {
      return readFileSync(join(w.root, path), "utf8");
    } catch {
      return "";
    }
  };
  const plan = read(".mateide/native/plan.md");
  const agents = a.agents.map((x, i) => ({ n: i + 1, type: x.type, description: x.description, status: x.status, startedAt: iso(x.startedAt), endedAt: iso(x.endedAt ?? 0), activeMs: x.activeMs, tools: x.tools, filesWritten: x.files.map(outside), tokens: x.tokens }));
  const out: { name: string; data: string }[] = [
    { name: "01-prompt.md", data: a.commands.map((c) => `## /${c.name} (${iso(c.at)})\n\n${c.args || "(no argument)"}\n`).join("\n") },
    { name: "03-events.json", data: json([...a.commands.map((c) => ({ at: iso(c.at), type: "command", name: c.name })), ...a.agents.flatMap((x) => x.spans.flatMap(([from, to]) => [{ at: iso(from), type: "agent.started", agent: x.type, description: x.description }, { at: iso(to), type: "agent.ended", agent: x.type, description: x.description }]))].sort((p, q) => String(p.at).localeCompare(String(q.at)))) },
    { name: "04-delegations.json", data: json(agents) },
    ...a.agents.map((x, i) => ({ name: `05-communications/${String(i + 1).padStart(2, "0")}-${x.type}.md`, data: `# ${x.type}: ${x.description}\n\n## Task\n\n${x.prompt}\n\n## Report\n\n${x.report || "(none: it was stopped before answering)"}\n` })),
    { name: "06-tools.json", data: json(a.toolCalls.map((c) => ({ at: iso(c.at), by: c.by, tool: c.tool, target: outside(c.target), failed: c.failed }))) },
    { name: "07-requirements.md", data: plan || "(no plan.md)\n" },
    { name: "08-tests.json", data: json({ note: "Read from the output of the test commands the session ran.", runs: a.tests.map((t) => ({ ...t, at: iso(t.at) })) }) },
    { name: "09-corrections.md", data: a.agents.filter((x) => /review/.test(x.type) || /corregi|fix|F\d/i.test(x.description)).map((x) => `## ${x.type}: ${x.description}\n\n${x.report}\n`).join("\n") || "(none)\n" },
    { name: "11-tokens.json", data: json({ formulas: { total: "input + output + cacheRead + cacheWrite, each response counted once by message.id", subagents: "the same sum over the subagent transcripts, included in total", thinking: "already inside output" }, main: a.own, total: a.total }) },
    { name: "12-duration.json", data: json({ wallMs: w.durationMs, agentAccumulatedMs: w.agentMs, agentWallMs: w.agentWallMs }) },
    { name: "13-final-report.md", data: `# ${w.project}: ${w.label}\n\n${w.missing.map((m) => `- Missing: ${m}`).join("\n")}\n\n## Last message of the session\n\n${a.finalMessage}\n` },
    { name: "14-workflow.mmd", data: `flowchart TD\n  O[Mate Orchestrator]\n${agents.map((x) => `  O -->|${x.n}| A${x.n}["${x.type}: ${x.description.replace(/["\n]/g, "'")} (${x.status})"]`).join("\n")}\n` },
    { name: "summary.json", data: json({ ...w, root: "<project>" }) },
  ];
  for (const agent of new Set(a.agents.map((x) => x.type))) {
    const profile = read(`.claude/agents/${agent}.md`);
    if (/^[\w-]+$/.test(agent) && profile) out.push({ name: `02-agents/${agent}.md`, data: profile });
  }
  const changes: { path: string; bytes: number; sha256: string }[] = [];
  const base = realpathSync(w.root);
  for (const path of w.files) {
    const full = join(w.root, path);
    // Only regular files that are really inside the project.
    if (SKIP.test(path) || !existsSync(full) || !realpathSync(full).startsWith(base + sep) || statSync(full).size > 512_000) continue;
    const data = readFileSync(full);
    changes.push({ path, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") });
    if (!data.includes(0)) out.push({ name: `10-project-files/${path}`, data: data.toString() });
  }
  out.push({ name: "10-file-changes.json", data: json({ note: "Files written while the run was going, as they are now.", files: changes }) });
  return out.map((f) => ({ name: f.name, data: clean(f.data) })).sort((x, y) => x.name.localeCompare(y.name));
}

export const evidenceZip = (w: Workflow, a: SessionAnalysis) => zip(evidenceFiles(w, a), new Date(w.lastAt));
