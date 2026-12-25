import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import * as pty from "node-pty";
import type { NpmScript, TermCreateReq, TermCreateRes, TermEvent, TermForeground } from "../shared";
import { childEnv } from "./env";
import { t as tr } from "../i18n/index.ts";

// Integrated terminal: real shells on pseudo-terminals (node-pty), owned by the window that created them.
// The renderer draws them with xterm.js; this module only moves bytes and validates what the renderer asks for.

const MAX_TERMINALS = 12;
const FLUSH_MS = 8;
const FLUSH_BYTES = 64 * 1024;
const MAX_WRITE = 1024 * 1024;
const ID = /^[A-Za-z0-9-]{8,64}$/;

interface Term {
  id: string;
  owner: number;
  proc: pty.IPty;
  shell: string;
  cwd: string;
  pending: string;
  timer: NodeJS.Timeout | null;
}

const terms = new Map<string, Term>();

// On Windows SHELL is ignored: Git Bash and friends export a POSIX path there that cannot be spawned.
const defaultShell = () => (process.platform === "win32" ? "powershell.exe" : process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash"));
// macOS terminals run login shells (that is where Homebrew and friends set up the PATH).
const shellArgs = process.platform === "win32" ? [] : process.platform === "darwin" ? ["-l", "-i"] : ["-i"];
const clamp = (n: unknown, min: number, max: number, fallback: number) => (Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n as number))) : fallback);

/**
 * Variables a parent Claude Code session exports. A `claude` started in a terminal that inherits them believes it is a
 * child session and does not save its transcript, so its history would be lost. Auth, provider and model settings stay.
 */
const PARENT_SESSION_VARS = [
  "CLAUDECODE",
  "CLAUDE_PID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
];

const shellEnv = (): Record<string, string> => {
  const env = childEnv({ TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "mateide" });
  for (const k of PARENT_SESSION_VARS) delete env[k];
  // An app opened from the Finder has no locale: without it accents and symbols come out broken.
  if (process.platform === "darwin" && !env.LANG && !env.LC_ALL) env.LANG = "en_US.UTF-8";
  return env;
};

export function createTerminal(owner: number, req: TermCreateReq, emit: (ev: TermEvent) => void): TermCreateRes {
  if (!req || typeof req.id !== "string" || !ID.test(req.id)) return { ok: false, error: tr("Id de terminal inválido.") };
  if (terms.has(req.id)) return { ok: false, error: tr("Ya existe una terminal con ese id.") };
  if (terms.size >= MAX_TERMINALS) return { ok: false, error: tr("Máximo {MAX_TERMINALS} terminales abiertas.", { MAX_TERMINALS }) };
  // With no repo open the terminal starts in the home folder.
  const cwd = req && req.cwd === "" ? homedir() : req?.cwd;
  try {
    if (typeof cwd !== "string" || !statSync(cwd).isDirectory()) return { ok: false, error: tr("La carpeta de trabajo no existe.") };
  } catch {
    return { ok: false, error: tr("La carpeta de trabajo no existe.") };
  }
  // The command is typed into the user's own shell, so it must be one plain line.
  if (req.command !== undefined && (typeof req.command !== "string" || req.command.length > 4000 || /[\r\n\0]/.test(req.command))) return { ok: false, error: tr("Comando inicial inválido.") };

  const shell = defaultShell();
  let proc: pty.IPty;
  try {
    proc = pty.spawn(shell, shellArgs, {
      name: "xterm-256color",
      cols: clamp(req.cols, 2, 500, 80),
      rows: clamp(req.rows, 1, 300, 24),
      cwd,
      env: shellEnv(),
    });
  } catch (e) {
    return { ok: false, error: tr("No se pudo abrir la shell: {v}", { v: e instanceof Error ? e.message : String(e) }) };
  }

  const term: Term = { id: req.id, owner, proc, shell, cwd, pending: "", timer: null };
  terms.set(req.id, term);

  // Output is coalesced into short batches so a chatty command does not flood the IPC channel.
  const flush = () => {
    if (term.timer) clearTimeout(term.timer);
    term.timer = null;
    if (term.pending) emit({ id: term.id, type: "data", data: term.pending });
    term.pending = "";
  };
  let started = false;
  const typeInitial = () => {
    if (started || !req.command) return;
    started = true;
    proc.write(`${req.command}\r`);
  };
  proc.onData((d) => {
    term.pending += d;
    if (term.pending.length >= FLUSH_BYTES) flush();
    else if (!term.timer) term.timer = setTimeout(flush, FLUSH_MS);
    if (req.command && !started) setTimeout(typeInitial, 150); // the prompt is up: type the command
  });
  if (req.command) setTimeout(typeInitial, 1500); // fallback for shells that print nothing before the prompt
  proc.onExit(({ exitCode, signal }) => {
    flush();
    terms.delete(term.id);
    emit({ id: term.id, type: "exit", code: exitCode, signal: signal ?? null });
  });
  return { ok: true, shell: basename(shell), pid: proc.pid };
}

const owned = (owner: number, id: string): Term | null => {
  const t = typeof id === "string" ? terms.get(id) : undefined;
  return t && t.owner === owner ? t : null;
};

export function writeTerminal(owner: number, id: string, data: string): void {
  if (typeof data !== "string" || data.length > MAX_WRITE) return;
  owned(owner, id)?.proc.write(data);
}

export function resizeTerminal(owner: number, id: string, cols: number, rows: number): void {
  const t = owned(owner, id);
  if (!t) return;
  try {
    t.proc.resize(clamp(cols, 2, 500, 80), clamp(rows, 1, 300, 24));
  } catch {
    /* the process may have just exited */
  }
}

export function killTerminal(owner: number, id: string): void {
  owned(owner, id)?.proc.kill();
}

export function killOwned(owner: number): void {
  for (const t of [...terms.values()]) if (t.owner === owner) t.proc.kill();
}

export function killAll(): void {
  for (const t of [...terms.values()]) t.proc.kill();
}

/** Who owns the terminal right now: the shell (at the prompt) or something running inside it. */
export function foreground(owner: number, id: string): TermForeground | null {
  const t = owned(owner, id);
  if (!t) return null;
  try {
    const name = basename(t.proc.process || "");
    return { name, isShell: name === basename(t.shell) };
  } catch {
    return null;
  }
}

/** `scripts` of the repo's package.json, for `npm run` suggestions. */
export function npmScripts(root: string): NpmScript[] {
  try {
    const file = join(root, "package.json");
    if (typeof root !== "string" || !existsSync(file)) return [];
    const scripts = JSON.parse(readFileSync(file, "utf8")).scripts ?? {};
    return Object.entries(scripts)
      .filter(([, v]) => typeof v === "string")
      .slice(0, 200)
      .map(([name, command]) => ({ name, command: String(command) }));
  } catch {
    return [];
  }
}

/** Open terminals of one window per start folder (a terminal keeps the folder it was born in). */
export function terminalCounts(owner: number): Map<string, number> {
  const out = new Map<string, number>();
  for (const t of terms.values()) if (t.owner === owner) out.set(t.cwd, (out.get(t.cwd) ?? 0) + 1);
  return out;
}
