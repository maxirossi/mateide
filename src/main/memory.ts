import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MemoryEntry, MemoryResult } from "../shared";
import { t } from "../i18n/index.ts";

// Read-only view of Claude Code's per-project memory (~/.claude/projects/<encoded-repo>/memory/*.md). Never writes.

const memoryDir = (root: string) => join(homedir(), ".claude", "projects", root.replace(/[^a-zA-Z0-9]/g, "-"), "memory");

/** Minimal frontmatter reader: top-level `key: value` pairs plus `metadata.type`. */
function parse(raw: string): { meta: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!m) return { meta: {}, body: raw };
  const meta: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^\s*([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (kv && kv[2]) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, "");
  }
  return { meta, body: m[2].trim() };
}

export function readMemory(root: string): MemoryResult {
  const dir = memoryDir(root);
  if (!existsSync(dir)) return { ok: false, error: t("Este repo no tiene memoria de Claude Code ({dir}).", { dir }) };
  let index = "";
  const entries: MemoryEntry[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".md")) continue;
    const path = join(dir, f);
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    if (f === "MEMORY.md") {
      index = raw;
      continue;
    }
    const { meta, body } = parse(raw);
    entries.push({
      file: f,
      name: meta.name || f.replace(/\.md$/, ""),
      description: meta.description ?? "",
      type: meta.type ?? f.split("_")[0],
      body,
      mtimeMs: statSync(path).mtimeMs,
    });
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { ok: true, dir, index, entries };
}
