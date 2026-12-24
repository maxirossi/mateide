import type { CatalogItem, CatalogKind, CatalogResult, CatalogUse } from "../shared";
import { parseFrontmatter } from "./frontmatter";
import { allTraces } from "./claude";
import { Source, sourceFor } from "./source";

// Skills, commands, hooks and prompts the repo defines, joined with their usage in indexed sessions. Read-only.

const RECENT = 15;
/** Slash commands that belong to Claude Code itself, not to the harness. */
const BUILTIN = new Set(["exit", "clear", "help", "compact", "model", "config", "resume", "login", "logout", "init", "memory", "status", "cost", "context", "fast", "usage", "permissions", "agents", "mcp", "hooks", "ide", "doctor"]);

const firstDir = (src: Source, rels: string[]) => rels.find((r) => src.isDir(r));
const readSafe = (src: Source, rel: string) => src.readFile(rel) ?? "";

function make(kind: CatalogKind, name: string, defined: boolean, extra: Partial<CatalogItem> = {}): CatalogItem {
  return { kind, name, defined, description: "", hint: "", path: "", wiredIn: [], hasUsage: kind === "skill" || kind === "command", uses: 0, sessions: 0, lastUsed: "", recent: [], ...extra };
}

function skills(src: Source): CatalogItem[] {
  const dir = firstDir(src, [".claude/skills"]);
  if (!dir) return [];
  return src
    .listDir(dir)
    .filter((n) => src.exists(`${dir}/${n}/SKILL.md`))
    .map((n) => {
      const fm = parseFrontmatter(readSafe(src, `${dir}/${n}/SKILL.md`));
      return make("skill", fm.name || n, true, { description: fm.description ?? "", hint: fm["argument-hint"] ?? "", path: `${dir}/${n}/SKILL.md` });
    });
}

function commands(src: Source): CatalogItem[] {
  const dir = firstDir(src, [".claude/commands"]);
  if (!dir) return [];
  return src
    .listDir(dir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => {
      const fm = parseFrontmatter(readSafe(src, `${dir}/${f}`));
      return make("command", f.replace(/\.md$/, ""), true, { description: fm.description ?? "", hint: fm["argument-hint"] ?? "", path: `${dir}/${f}` });
    });
}

/** Maps hook file name → "Event (matcher)" from the project's settings.json. */
function hookWiring(src: Source): Map<string, string[]> {
  const wired = new Map<string, string[]>();
  try {
    const hooks = JSON.parse(readSafe(src, ".claude/settings.json") || "{}").hooks ?? {};
    for (const [event, groups] of Object.entries<any>(hooks)) {
      for (const g of Array.isArray(groups) ? groups : []) {
        for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
          const cmd = String(h?.command ?? "");
          const file = /([\w.-]+\.(?:sh|mjs|js|py))/.exec(cmd)?.[1];
          if (!file) continue;
          const label = g.matcher ? `${event} (${g.matcher})` : event;
          wired.set(file, [...(wired.get(file) ?? []), label]);
        }
      }
    }
  } catch {
    /* settings.json missing or malformed: hooks just show as not wired */
  }
  return wired;
}

/** First meaningful comment line after the shebang, used as the hook's title. */
function hookTitle(raw: string): string {
  for (const line of raw.split("\n").slice(1, 12)) {
    const t = line.replace(/^\s*(#|\/\/)\s?/, "").trim();
    if (line.trim().startsWith("#") || line.trim().startsWith("//")) if (t) return t;
  }
  return "";
}

function hooks(src: Source): CatalogItem[] {
  const dir = firstDir(src, [".claude/hooks"]);
  if (!dir) return [];
  const wiring = hookWiring(src);
  return src
    .listDir(dir)
    .filter((f) => !src.isDir(`${dir}/${f}`))
    .map((f) => {
      const raw = readSafe(src, `${dir}/${f}`);
      return make("hook", f, true, { description: hookTitle(raw), path: `${dir}/${f}`, wiredIn: wiring.get(f) ?? [] });
    });
}

export async function listCatalog(root: string, ref: string | null = null): Promise<CatalogResult> {
  const rows: { sessionId: string; sessionTitle: string; kind: string; time: string; summary: string }[] = [];
  for (const t of await allTraces(root)) {
    for (const e of t.events) {
      if ((e.kind === "tool" && e.name === "Skill") || e.kind === "prompt") rows.push({ sessionId: t.summary.id, sessionTitle: t.summary.title, kind: e.kind === "prompt" ? "prompt" : "tool", time: e.time, summary: e.summary });
    }
  }
  const src = sourceFor(root, ref);
  const items = [...skills(src), ...commands(src), ...hooks(src)];
  const find = (kind: CatalogKind, name: string) => items.find((i) => i.kind === kind && i.name === name);
  const sessionsOf = new Map<CatalogItem, Set<string>>();

  const record = (item: CatalogItem, use: CatalogUse) => {
    item.uses += 1;
    if (use.time > item.lastUsed) item.lastUsed = use.time;
    (sessionsOf.get(item) ?? sessionsOf.set(item, new Set()).get(item)!).add(use.sessionId);
    item.recent.push(use);
  };

  for (const r of rows) {
    if (r.kind === "tool") {
      const name = /"skill"\s*:\s*"([^"]+)"/.exec(r.summary)?.[1];
      if (!name) continue;
      const args = /"args"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(r.summary)?.[1] ?? "";
      let item = find("skill", name) ?? find("command", name);
      if (!item) {
        item = make("skill", name, false);
        items.push(item);
      }
      record(item, { sessionId: r.sessionId, sessionTitle: r.sessionTitle, time: r.time, args, via: "skill-tool" });
    } else {
      const name = /<command-name>\/?([^<\s]+)<\/command-name>/.exec(r.summary)?.[1];
      if (!name || BUILTIN.has(name)) continue;
      const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(r.summary)?.[1]?.trim() ?? "";
      let item = find("command", name) ?? find("skill", name);
      if (!item) {
        item = make("command", name, false);
        items.push(item);
      }
      record(item, { sessionId: r.sessionId, sessionTitle: r.sessionTitle, time: r.time, args, via: "slash" });
    }
  }

  for (const i of items) {
    i.sessions = sessionsOf.get(i)?.size ?? 0;
    i.recent = i.recent.sort((a, b) => b.time.localeCompare(a.time)).slice(0, RECENT);
  }
  items.sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name));
  return { ok: true, items };
}
