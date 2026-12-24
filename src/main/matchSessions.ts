import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { projectDir, readLines, textOf } from "./transcript";

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
const CANDIDATES = 24;
const TAIL_ENTRIES = 80;
const PROBE = 30;
const MIN_SCORE = 2;

/** Text a transcript showed on screen lately (what people said and what Claude answered), normalised for substring checks. */
function tailBlob(file: string): string {
  const parts: string[] = [];
  for (const e of readLines(file).slice(-TAIL_ENTRIES)) {
    const content = e?.message?.content;
    if (e?.type === "user" || e?.type === "assistant") parts.push(textOf(content));
  }
  return norm(parts.join(" "));
}

/** Probes of a saved terminal screen: the first characters of each long line, which survive terminal wrapping. */
export function screenProbes(text: string): string[] {
  const seen = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = norm(raw.replace(/^[\s>●❯*⎿└│]+/u, ""));
    if (line.length >= PROBE) seen.add(line.slice(0, PROBE));
  }
  return [...seen];
}

/** Pairs each saved screen with the Claude conversation it was showing, one conversation per screen. `null` where nothing matched well enough.
 *  `taken` are session ids other tabs already own. */
export function matchSessions(cwd: string, screens: string[], taken: string[] = [], base?: string): (string | null)[] {
  const out: (string | null)[] = screens.map(() => null);
  let files: { id: string; blob: string }[] = [];
  try {
    const dir = projectDir(cwd, base);
    files = readdirSync(dir)
      .filter((f) => /^[0-9a-f-]{36}\.jsonl$/i.test(f) && !taken.includes(f.slice(0, -6)))
      .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
      .slice(0, CANDIDATES)
      .map(({ f }) => ({ id: f.slice(0, -6), blob: tailBlob(join(dir, f)) }));
  } catch {
    return out;
  }
  const probes = screens.map(screenProbes);
  const scores: { tab: number; id: string; score: number }[] = [];
  probes.forEach((ps, tab) => files.forEach((c) => scores.push({ tab, id: c.id, score: ps.filter((p) => c.blob.includes(p)).length })));
  const usedIds = new Set<string>();
  for (const s of scores.sort((a, b) => b.score - a.score)) {
    if (s.score < MIN_SCORE) break;
    if (out[s.tab] || usedIds.has(s.id)) continue;
    out[s.tab] = s.id;
    usedIds.add(s.id);
  }
  return out;
}
