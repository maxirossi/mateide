import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sourceFor } from "./source";
import type { AgentDef, BundledAgent, InstallAgentsResult } from "../shared";
import { getLang, t } from "../i18n/index.ts";

// Agents the repo defines for Claude Code: .claude/agents/<name>.md with a YAML frontmatter (name, description).
// MateIDE only lists them; running one is `claude --agent <name>` typed in a terminal.

const DIR = ".claude/agents";
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function frontmatter(text: string): Record<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const out: Record<string, string> = {};
  if (!m) return out;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, "").trim();
  }
  return out;
}

export function listAgents(root: string, ref: string | null): AgentDef[] {
  const src = sourceFor(root, ref);
  const out: AgentDef[] = [];
  for (const file of src.listDir(DIR)) {
    if (!file.endsWith(".md")) continue;
    const path = `${DIR}/${file}`;
    const fm = frontmatter(src.readFile(path) ?? "");
    const name = fm.name || file.replace(/\.md$/, "");
    if (!NAME.test(name)) continue;
    out.push({ name, description: (fm.description ?? "").slice(0, 400), path });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// ---- MateIDE's own agents ----
// They ship inside the app (resources/agents/*.md) and are copied to <repo>/.claude/agents/ only when the user asks.
// English copies live in resources/agents/en/ (same file names, so "installed" is detected the same in either language).
// Nothing is ever overwritten unless `overwrite` is true, which the UI sends only after a confirmation.

export const BUNDLED_AGENT_NAMES = ["mate-help", "mate-backend", "mate-frontend", "mate-test"] as const;

const localized = (templatesDir: string) => (getLang() === "en" ? join(templatesDir, "en") : templatesDir);

/** The bundled agents with their description and whether the repo (working tree) already has a file for each. */
export function bundledAgents(templatesDir: string, root: string): BundledAgent[] {
  return BUNDLED_AGENT_NAMES.map((name) => {
    const text = readText(join(localized(templatesDir), `${name}.md`));
    return { name, description: (frontmatter(text ?? "").description ?? "").slice(0, 400), installed: existsSync(join(root, DIR, `${name}.md`)) };
  });
}

/** True when the working tree has no agent at all (own or MateIDE's) in .claude/agents/: the case where installing is offered. */
export function repoHasNoAgents(root: string): boolean {
  try {
    return !readdirSync(join(root, DIR)).some((f) => f.endsWith(".md"));
  } catch {
    return true; // no folder = no agents
  }
}

export function installAgents(templatesDir: string, root: string, overwrite: boolean): InstallAgentsResult {
  const created: string[] = [];
  const overwritten: string[] = [];
  const skipped: string[] = [];
  try {
    if (!statSync(root).isDirectory()) return { ok: false, error: t("La carpeta del repo no existe.") };
  } catch {
    return { ok: false, error: t("La carpeta del repo no existe.") };
  }
  const dest = join(root, DIR);
  for (const name of BUNDLED_AGENT_NAMES) {
    const text = readText(join(localized(templatesDir), `${name}.md`));
    if (text === null) return { ok: false, error: t("Falta la plantilla {name}.md en la app.", { name }) };
    const file = join(dest, `${name}.md`);
    const exists = existsSync(file);
    if (exists && !overwrite) {
      skipped.push(name);
      continue;
    }
    try {
      mkdirSync(dest, { recursive: true });
      writeFileSync(file, text);
    } catch (e) {
      return { ok: false, error: t("No se pudo escribir {name}.md: {v}", { name, v: e instanceof Error ? e.message : String(e) }) };
    }
    (exists ? overwritten : created).push(name);
  }
  return { ok: true, created, overwritten, skipped };
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}
