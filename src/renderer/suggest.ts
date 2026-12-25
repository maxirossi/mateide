import type { NpmScript } from "../shared";
import { t } from "../i18n/index.ts";

// Command suggestions for the integrated terminal. Pure: given the line typed so far and what the app knows about the
// repo (agents, npm scripts, branches, this session's history), it returns what to offer.

export type SuggestKind = "command" | "option" | "value" | "script" | "branch" | "agent" | "history" | "slash" | "skill";

export interface Suggestion {
  label: string;
  /** Text to type to accept it (the part after what is already typed, once `replaceLen` characters are erased). */
  insert: string;
  /** Characters of the current word to erase before inserting (0 for history suffixes). */
  replaceLen: number;
  kind: SuggestKind;
  detail: string;
  /** Insert exactly `insert`, without the trailing space normally added after a word (used by @ expansions). */
  raw?: boolean;
  /** Move the cursor this many characters back after inserting (to sit inside the closing quote of `claude "/cmd "`). */
  back?: number;
  /** Came from the @ launcher: the line is replaced by a ready-to-run command, never executed until Enter. */
  mention?: boolean;
}

export interface SuggestContext {
  agents: { name: string; description: string }[];
  /** Project slash commands (.claude/commands). */
  slash: { name: string; description: string }[];
  skills: { name: string; description: string }[];
  scripts: NpmScript[];
  branches: string[];
  history: string[];
}

export const MAX_SUGGESTIONS = 12;
export const MAX_MENTIONS = 250;

const TOP: [string, string][] = [
  ["claude", "Claude Code: abrir una sesión o invocar un agente (--agent)"],
  ["git", "Control de versiones"],
  ["npm", "Scripts y dependencias de Node"],
  ["npx", "Ejecutar un paquete de npm"],
  ["node", "Ejecutar JavaScript"],
  ["docker", "Contenedores"],
  ["docker compose", "Stack local con docker compose"],
  ["./mvnw", "Maven wrapper (backend Java)"],
  ["gh", "GitHub CLI"],
];

const CLAUDE_FLAGS: [string, string][] = [
  ["--agent", "Iniciar la sesión con un agente del repo"],
  ["--model", "Modelo de la sesión (sonnet, opus, haiku…)"],
  ["--continue", "Continuar la última conversación"],
  ["--resume", "Retomar una conversación anterior"],
  ["--print", "Responder una vez y salir (modo no interactivo)"],
  ["--permission-mode", "Modo de permisos de la sesión"],
  ["--add-dir", "Carpetas adicionales a las que puede acceder"],
  ["--settings", "Archivo de configuración a usar"],
  ["--verbose", "Salida detallada"],
  ["--version", "Mostrar la versión"],
  ["--help", "Mostrar la ayuda"],
];
const CLAUDE_VALUES: Record<string, [string, string][]> = {
  "--model": [["sonnet", "alias del modelo Sonnet más reciente"], ["opus", "alias del modelo Opus más reciente"], ["haiku", "alias del modelo Haiku más reciente"]],
  "--permission-mode": [["default", "pide permiso para cada acción"], ["acceptEdits", "acepta ediciones de archivos"], ["plan", "solo planifica, no ejecuta"]],
};

const GIT_SUBS: [string, string][] = [
  ["status", "Estado del árbol de trabajo"], ["diff", "Cambios sin commitear"], ["log", "Historial de commits"], ["add", "Agregar archivos al commit"],
  ["commit", "Crear un commit"], ["switch", "Cambiar de rama"], ["checkout", "Cambiar de rama o restaurar archivos"], ["branch", "Listar o crear ramas"],
  ["pull", "Traer y integrar cambios del remoto"], ["fetch", "Traer cambios sin integrar"], ["push", "Subir commits"], ["stash", "Guardar cambios temporalmente"],
  ["merge", "Integrar otra rama"], ["rebase", "Reaplicar commits sobre otra base"], ["worktree", "Gestionar worktrees"], ["show", "Mostrar un commit"], ["restore", "Restaurar archivos"],
];
const GIT_BRANCH_SUBS = new Set(["checkout", "switch", "branch", "merge", "rebase", "diff", "log", "show", "cherry-pick"]);
const NPM_SUBS: [string, string][] = [["run", "Ejecutar un script de package.json"], ["install", "Instalar dependencias"], ["ci", "Instalación limpia desde el lockfile"], ["test", "Correr los tests"], ["start", "Iniciar la app"], ["ls", "Listar dependencias"]];

const SECRET = /token|passw|secret|api[_-]?key|authorization|bearer|ghp_|gho_|sk-[a-z0-9]/i;
/** A command line worth remembering for suggestions: never one that looks like it carries a credential. */
export const rememberable = (line: string) => line.trim().length > 1 && !SECRET.test(line);

const norm = (s: string) => s.toLowerCase();

/** Items whose name starts with `cur`; with `loose`, those that merely contain it come after (useful for long names: branches, scripts, agents). */
function match<T>(items: T[], name: (t: T) => string, cur: string, loose = false): T[] {
  if (!cur) return items;
  const c = norm(cur);
  const starts = items.filter((i) => norm(name(i)).startsWith(c));
  if (!loose) return starts;
  return [...starts, ...items.filter((i) => !norm(name(i)).startsWith(c) && norm(name(i)).includes(c))];
}

const mk = (label: string, cur: string, kind: SuggestKind, detail: string, insert = label): Suggestion => ({ label, insert, replaceLen: cur.length, kind, detail });

function claudeSuggestions(done: string[], cur: string, ctx: SuggestContext): Suggestion[] {
  const prev = done[done.length - 1];
  if (prev === "--agent") {
    return match(ctx.agents, (a) => a.name, cur, true).map((a) => mk(a.name, cur, "agent", a.description.split(/(?<=[.!?])\s/)[0].slice(0, 110)));
  }
  if (prev && CLAUDE_VALUES[prev]) return match(CLAUDE_VALUES[prev], (v) => v[0], cur).map(([v, d]) => mk(v, cur, "value", t(d)));
  if (prev && ["--resume", "--add-dir", "--settings"].includes(prev)) return [];
  const used = new Set(done);
  if (cur !== "" && !cur.startsWith("-")) return [];
  return match(CLAUDE_FLAGS.filter(([f]) => !used.has(f)), (f) => f[0], cur).map(([f, d]) => mk(f, cur, "option", t(d)));
}

const firstSentence = (d: string, n = 100) => (d.split(/(?<=[.!?])\s/)[0] ?? "").replace(/\s+/g, " ").slice(0, n);

/**
 * The @ launcher: a line that starts with `@` offers things to run. Picking one keeps `@name ` in the line, so the user writes
 * naturally after it (`@mate-help let's fix the login bug`); nothing runs until Enter, and then `expandMention` builds the real
 * command. Agents open Claude Code as that agent; slash commands and skills open it with `/name`; CLI commands and npm scripts
 * expand to their command line.
 */
function mentions(text: string, ctx: SuggestContext): Suggestion[] {
  const q = text.slice(1).replace(/^\//, "");
  const mk2 = (name: string, kind: SuggestKind, detail: string, insert: string, extra: Partial<Suggestion> = {}): Suggestion => ({ label: `@${name}`, insert, replaceLen: text.length, kind, detail, raw: true, mention: true, ...extra });
  const all: { name: string; s: Suggestion }[] = [];
  for (const a of ctx.agents) all.push({ name: a.name, s: mk2(a.name, "agent", t("Agente · {description}", { description: firstSentence(a.description) }), `@${a.name} `) });
  for (const c of ctx.slash) all.push({ name: c.name, s: mk2(c.name, "slash", t("Comando slash · {description}", { description: firstSentence(c.description) }), `@${c.name} `) });
  for (const k of ctx.skills) all.push({ name: k.name, s: mk2(k.name, "skill", `Skill · ${firstSentence(k.description)}`, `@${k.name} `) });
  for (const sc of ctx.scripts) all.push({ name: sc.name, s: mk2(sc.name, "script", `npm run · ${sc.command.slice(0, 80)}`, `@${sc.name} `) });
  const safe = all.filter((x) => /^[A-Za-z0-9 ._:/-]+$/.test(x.name)); // anything typed into the shell must be a plain word
  const c = q.toLowerCase();
  const starts = safe.filter((x) => x.name.toLowerCase().startsWith(c));
  const has = c ? safe.filter((x) => !x.name.toLowerCase().startsWith(c) && x.name.toLowerCase().includes(c)) : [];
  return [...starts, ...has].map((x) => x.s).slice(0, MAX_MENTIONS);
}

/** `@@` typed inside Claude Code (where a single `@` belongs to Claude): the text after it, or null when the line does not end in one. */
export const claudeAgentQuery = (line: string): string | null => /(?:^|\s)@@([A-Za-z0-9._-]*)$/.exec(line)?.[1] ?? null;

/**
 * Agents to offer after `@@` inside Claude Code. Accepting replaces `@@query` by `@agent-<name> `, which is how Claude Code
 * mentions an agent defined in .claude/agents (the typed text is erased with backspaces, then the mention is typed).
 */
export function claudeAgentSuggestions(query: string, ctx: SuggestContext): Suggestion[] {
  const q = query.toLowerCase();
  const safe = ctx.agents.filter((a) => /^[A-Za-z0-9._-]+$/.test(a.name));
  const starts = safe.filter((a) => a.name.toLowerCase().startsWith(q));
  const has = q ? safe.filter((a) => !a.name.toLowerCase().startsWith(q) && a.name.toLowerCase().includes(q)) : [];
  return [...starts, ...has].slice(0, MAX_MENTIONS).map((a) => ({ label: `@agent-${a.name}`, insert: `@agent-${a.name} `, replaceLen: query.length + 2, kind: "agent" as const, detail: t("Agente · {description}", { description: firstSentence(a.description) }), raw: true }));
}

/** The OS of the terminal the command is typed into ("linux" outside the app, i.e. in tests). */
const shellPlatform = (): string => (globalThis as { mate?: { platform?: string } }).mate?.platform ?? "linux";

/** Single-quote escaping for the user's shell (POSIX, or PowerShell on Windows): quotes, $, backticks and ! stay literal. */
export const shQuote = (s: string, platform: string = shellPlatform()) => (platform === "win32" ? `'${s.replace(/['\u2018\u2019]/g, "$&$&")}'` : `'${s.replace(/'/g, `'\\''`)}'`);

export type MentionKind = "agent" | "slash" | "skill" | "script";
export interface MentionParts {
  kind: MentionKind;
  name: string;
  /** Everything typed after the mention, with its original spacing (leading space included). */
  rest: string;
}

const PLAIN = /^[A-Za-z0-9 ._:/-]+$/;

/** Finds which mention a line starts with: `@mate-help text…`, `@/some-command args`. Null when it is not a known one. */
export function parseMention(line: string, ctx: SuggestContext): MentionParts | null {
  const text = line.replace(/^\s+/, "");
  if (!text.startsWith("@") || /[\r\n]/.test(text)) return null;
  const body = text.slice(1);
  const words = body.split(/\s+/).filter(Boolean);
  for (let n = Math.min(words.length, 1); n >= 1; n--) {
    const name = words.slice(0, n).join(" ").replace(/^\//, "");
    if (!PLAIN.test(name)) continue;
    const kind: MentionKind | null =
      n === 1 && ctx.agents.some((a) => a.name === name) ? "agent"
      : n === 1 && ctx.slash.some((c) => c.name === name) ? "slash"
      : n === 1 && ctx.skills.some((k) => k.name === name) ? "skill"
      : n === 1 && ctx.scripts.some((s) => s.name === name) ? "script"
      : null;
    if (!kind) continue;
    // `rest` keeps the spacing after the name exactly as typed
    const consumed = new RegExp(`^@/?${words.slice(0, n).map((w) => w.replace(/^\//, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+")}`).exec(text);
    return { kind, name, rest: consumed ? text.slice(consumed[0].length) : "" };
  }
  return null;
}

/**
 * The command a mention line stands for, ready to type into the shell, or null if the line is not a mention.
 * Free text after an agent, slash command or skill is ONE quoted argument (claude takes a single prompt); after an npm script it stays as the arguments the user typed.
 */
export function expandMention(line: string, ctx: SuggestContext): string | null {
  const m = parseMention(line, ctx);
  if (!m) return null;
  const text = m.rest.trim();
  switch (m.kind) {
    case "agent":
      return `claude --agent ${m.name}${text ? ` ${shQuote(text)}` : ""}`;
    case "slash":
    case "skill":
      return `claude ${shQuote(`/${m.name}${text ? ` ${text}` : ""}`)}`;
    case "script":
      return `npm run ${m.name}${text ? ` -- ${text}` : ""}`;
  }
}

/**
 * Suggestions for the line typed so far. `force` (Ctrl+Space) also offers the first-word commands on an empty line.
 * Returns [] whenever it cannot be sure what is being typed (open quotes, pipes…), so it never gets in the way.
 */
export function suggest(line: string, ctx: SuggestContext, opts: { force?: boolean } = {}): Suggestion[] {
  const text = line.replace(/^\s+/, "");
  if (text.startsWith("@")) {
    if (!/\s/.test(text)) return mentions(text, ctx);
    return [];
  }
  if ((text.match(/["']/g) ?? []).length % 2 === 1) return [];
  if (/[|;&><`$(]/.test(text)) return [];

  const endsWithSpace = /\s$/.test(text);
  const parts = text.length ? text.split(/\s+/).filter((p, i, a) => p !== "" || i === a.length - 1) : [];
  const done = endsWithSpace || parts.length === 0 ? parts.filter(Boolean) : parts.slice(0, -1);
  const cur = endsWithSpace || parts.length === 0 ? "" : parts[parts.length - 1];
  const out: Suggestion[] = [];

  if (done.length === 0) {
    if (cur === "" && !opts.force) return [];
    out.push(...match(TOP, (t) => t[0], cur).map(([n, d]) => mk(n, cur, "command", t(d))));
  } else {
    // "docker compose" is two words: treat the pair as the command
    const cmd = done[0];
    if (cmd === "claude") out.push(...claudeSuggestions(done, cur, ctx));
    else if (cmd === "npm") {
      if (done.length === 1) out.push(...match(NPM_SUBS, (s) => s[0], cur).map(([n, d]) => mk(n, cur, "command", t(d))));
      else if ((done[1] === "run" || done[1] === "run-script") && done.length === 2) out.push(...match(ctx.scripts, (s) => s.name, cur, true).map((s) => mk(s.name, cur, "script", s.command.slice(0, 110))));
    } else if (cmd === "git") {
      if (done.length === 1) out.push(...match(GIT_SUBS, (s) => s[0], cur).map(([n, d]) => mk(n, cur, "command", t(d))));
      else if (GIT_BRANCH_SUBS.has(done[1]) && !cur.startsWith("-")) out.push(...match(ctx.branches, (b) => b, cur, true).slice(0, 30).map((b) => mk(b, cur, "branch", t("rama"))));
    }
  }

  // Commands typed before in this session that continue the current line (shown as a plain suffix, nothing erased).
  if (text.trim() && !endsWithSpace) {
    for (const h of ctx.history) {
      if (h.length > text.length && h.startsWith(text) && !out.some((o) => o.label === h)) {
        out.push({ label: h, insert: h.slice(text.length), replaceLen: 0, kind: "history", detail: t("historial de esta sesión") });
      }
    }
  }

  const seen = new Set<string>();
  return out
    .filter((s) => {
      const key = `${s.kind}:${s.label}:${s.replaceLen}`;
      return seen.has(key) ? false : (seen.add(key), true);
    })
    .filter((s) => !(s.replaceLen === cur.length && s.label === cur && s.kind !== "history")) // already fully typed
    .slice(0, MAX_SUGGESTIONS);
}

/** What to type into the terminal to accept a suggestion: erase the typed part of the word, then the full text. */
export function acceptKeys(s: Suggestion): string {
  const trailingSpace = s.kind === "history" || s.raw ? "" : " ";
  return "\x7f".repeat(s.replaceLen) + s.insert + trailingSpace + "\x1b[D".repeat(s.back ?? 0);
}

/** Tracks what the user has typed on the current prompt line. It gives up (unsynced) whenever the shell may edit the line itself. */
export class LineTracker {
  line = "";
  synced = true;

  /** Feed raw terminal input (what xterm.js sends to the shell). Returns the command line when the user pressed Enter. */
  feed(data: string): string | null {
    if (data.startsWith("\x1b")) {
      if (data === "\x1b[200~" || data.startsWith("\x1b[200~")) {
        // bracketed paste: text arrives wrapped; take it as typed
        const body = data.replace(/\x1b\[200~|\x1b\[201~/g, "");
        if (!/[\x00-\x1f]/.test(body)) this.line += body;
        else this.synced = false;
        return null;
      }
      this.synced = false; // arrows, home/end, delete…: the shell moves or rewrites the line
      return null;
    }
    let submitted: string | null = null;
    for (const ch of data) {
      const code = ch.charCodeAt(0);
      if (ch === "\r") {
        submitted = this.synced ? this.line : null;
        this.line = "";
        this.synced = true;
      } else if (ch === "\x7f" || ch === "\b") this.line = this.line.slice(0, -1);
      else if (ch === "\x15" || ch === "\x03" || ch === "\x04") {
        this.line = "";
        this.synced = true;
      } else if (ch === "\x17") this.line = this.line.replace(/\s*\S*$/, "");
      else if (ch === "\t" || ch === "\x12" || ch === "\x0b" || ch === "\x19" || ch === "\x1a" || ch === "\x0c") this.synced = ch === "\x0c" ? this.synced : false;
      else if (code >= 32) this.line += ch;
    }
    return submitted;
  }
}
