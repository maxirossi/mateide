import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Pure helpers over Claude Code transcripts (~/.claude/projects/<encoded-folder>/<session>.jsonl). No database, no notes:
// both the history index (trace.ts) and the live observation layer (observe/) build on this file.

type Json = Record<string, any>;

export const projectsRoot = () => join(homedir(), ".claude", "projects");

/** Claude Code names a project folder after the working directory with every non-alphanumeric character as "-": lossy, so two
 *  different folders can share one project dir. Anything read from it must be checked against the `cwd` the transcript records. */
export const encodeCwd = (path: string) => path.replace(/[^a-zA-Z0-9]/g, "-");
export const projectDir = (root: string, base: string = projectsRoot()) => join(base, encodeCwd(root));

export function readLines(path: string): Json[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const out: Json[] = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* a partially written last line while the session is live */
    }
  }
  return out;
}

export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === "string" ? b : b?.type === "text" ? String(b.text ?? "") : ""))
      .join("\n");
  }
  return "";
}

export function summarizeInput(name: string, input: Json): string {
  const pick = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description;
  if (typeof pick === "string") return clip(pick, 240);
  try {
    return clip(JSON.stringify(input), 240);
  } catch {
    return name;
  }
}

