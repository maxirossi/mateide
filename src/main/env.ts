// Finding the user's tools (git, gh, claude, node, npm) and building the environment of the processes MateIDE starts.
// An app opened from an icon does not get the PATH of the terminal: macOS and Linux desktops give a minimal one, so the
// PATH of the login shell is read once and the usual install folders are appended. No Electron here: it is unit tested.
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";

type Env = Record<string, string | undefined>;

const listDelimiter = (platform: string) => (platform === "win32" ? ";" : ":");

/** Folders where CLI installers usually put binaries. Appended after the PATH, so what the user chose always wins. */
export function fallbackDirs(platform: string = process.platform, env: Env = process.env, home: string = homedir()): string[] {
  if (platform === "win32") {
    const w = win32.join;
    const appData = env.APPDATA ?? w(home, "AppData", "Roaming");
    const local = env.LOCALAPPDATA ?? w(home, "AppData", "Local");
    const programs = env.ProgramFiles ?? "C:\\Program Files";
    return [
      w(home, ".local", "bin"), w(appData, "npm"), w(programs, "nodejs"), w(programs, "Git", "cmd"), w(programs, "GitHub CLI"),
      w(local, "Programs", "Git", "cmd"), w(local, "Volta", "bin"), w(local, "Microsoft", "WinGet", "Links"), w(home, "scoop", "shims"),
    ];
  }
  const j = posix.join;
  return [
    j(home, ".local", "bin"), j(home, ".claude", "local"), "/usr/local/bin", "/opt/homebrew/bin", j(home, ".npm-global", "bin"),
    j(home, "bin"), j(home, ".volta", "bin"), ...nodeManagerDirs(home), "/usr/bin",
  ];
}

/** nvm and fnm only add their Node to the PATH from a shell profile: the newest installed version, as a last resort. */
function nodeManagerDirs(home: string): string[] {
  const out: string[] = [];
  for (const [base, tail] of [
    [join(home, ".nvm", "versions", "node"), "bin"],
    [join(home, ".local", "share", "fnm", "node-versions"), join("installation", "bin")],
    [join(home, "Library", "Application Support", "fnm", "node-versions"), join("installation", "bin")],
  ]) {
    try {
      const newest = readdirSync(base).filter((n) => /^v\d/.test(n)).sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
      if (newest) out.push(join(base, newest, tail));
    } catch {
      /* not installed */
    }
  }
  return out;
}

const pathKey = (env: Env) => Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";

export function searchDirs(platform: string = process.platform, env: Env = process.env): string[] {
  return [...new Set([...(env[pathKey(env)] ?? "").split(listDelimiter(platform)), ...fallbackDirs(platform, env)].filter(Boolean))];
}

const MARK = "__MATEIDE_ENV__";

/** The PATH= line printed by `env` between the two marks; anything the shell profile prints outside them is ignored. */
export function parseShellPath(output: string): string | null {
  const body = output.split(MARK)[1];
  return body ? (/^PATH=(.*)$/m.exec(body)?.[1]?.trim() || null) : null;
}

function loginShellPath(platform: string, env: Env): Promise<string | null> {
  const shell = env.SHELL || (platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(parseShellPath(out));
    };
    // Detached: an interactive shell must not take over the terminal MateIDE may have been started from.
    const child = spawn(shell, ["-i", "-l", "-c", `echo ${MARK}; env; echo ${MARK}`], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish();
    }, 5000);
    child.stdout?.on("data", (d) => (out += d));
    child.on("error", finish);
    child.on("close", finish);
  });
}

/** Sets process.env.PATH to what a terminal would see, so every `git`, `gh`… started later finds the same tools. */
export async function refreshPath(platform: string = process.platform, env: Env = process.env): Promise<void> {
  const fromShell = platform === "win32" ? null : await loginShellPath(platform, env);
  const sep = listDelimiter(platform);
  const dirs = [...(fromShell ?? "").split(sep), ...searchDirs(platform, env)];
  env[pathKey(env)] = [...new Set(dirs.filter(Boolean))].join(sep);
}

/**
 * The environment handed to the user's tools: one PATH (Windows spells it "Path") and, inside an AppImage, without the
 * variables that point into the mounted image, which would make the user's programs load MateIDE's libraries.
 */
export function childEnv(extra: Record<string, string> = {}, source: Env = process.env, platform: string = process.platform): Record<string, string> {
  const env: Env = { ...source };
  const sep = listDelimiter(platform);
  const dirs = searchDirs(platform, env);
  delete env[pathKey(env)];
  env.PATH = dirs.join(sep);
  const appDir = env.APPDIR;
  if (appDir) {
    for (const k of ["PATH", "LD_LIBRARY_PATH", "XDG_DATA_DIRS", "GSETTINGS_SCHEMA_DIR"]) {
      const kept = (env[k] ?? "").split(sep).filter((p) => p && !p.startsWith(appDir));
      if (kept.length) env[k] = kept.join(sep);
      else delete env[k];
    }
    for (const k of ["APPDIR", "APPIMAGE", "ARGV0", "OWD"]) delete env[k];
  }
  return { ...(env as Record<string, string>), ...extra };
}

/** Full path of a command found in the search folders, or null. On Windows: `.exe`, then the `.cmd`/`.bat` npm creates. */
export function resolveTool(name: string, platform: string = process.platform, env: Env = process.env): string | null {
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat"] : [""];
  for (const dir of searchDirs(platform, env)) {
    for (const ext of exts) {
      const file = join(dir, name + ext);
      try {
        accessSync(file, constants.X_OK);
        if (statSync(file).isFile()) return file;
      } catch {
        /* next */
      }
    }
  }
  return null;
}

/** The script or program an npm `.cmd` shim launches, relative to the shim's folder. */
export const shimTarget = (content: string): string | null => /"%(?:~dp0|dp0%)\\?([^"%]+\.(?:exe|js|cjs|mjs))"/i.exec(content)?.[1] ?? null;

/**
 * How to start a resolved tool without a shell. Node refuses to spawn `.cmd` files directly and going through cmd.exe would
 * let text typed by the user be read as commands, so the npm shim is opened and its real target is started instead.
 */
export function spawnable(file: string, args: string[], platform: string = process.platform): { file: string; args: string[] } {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(file)) return { file, args };
  try {
    const dir = dirname(file);
    // npm and npx ship their own hand-written launchers, which name their script through variables.
    const own = /(?:^|[\\/])(npm|npx)\.cmd$/i.exec(file)?.[1].toLowerCase();
    const bundled = own ? join(dir, "node_modules", "npm", "bin", `${own}-cli.js`) : null;
    const target = bundled && existsSync(bundled) ? null : shimTarget(readFileSync(file, "utf8"));
    const full = target ? join(dir, ...target.split("\\")) : bundled;
    if (full) {
      if (/\.exe$/i.test(full)) return { file: full, args };
      const beside = join(dir, "node.exe");
      const node = existsSync(beside) ? beside : resolveTool("node", platform);
      if (node) return { file: node, args: [full, ...args] };
    }
  } catch {
    /* unreadable shim: fall through, the spawn error says which file failed */
  }
  return { file, args };
}

/** The variables of the person's interactive shell, which is what a command typed into a terminal really gets. Null if it
 * cannot be read. */
export function shellVariables(platform: string = process.platform, env: Env = process.env): Promise<Record<string, string> | null> {
  if (platform === "win32") return Promise.resolve({});
  const shell = env.SHELL || (platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  return new Promise((resolve) => {
    const child = spawn(shell, ["-i", "-l", "-c", `echo ${MARK}; env; echo ${MARK}`], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    const finish = () => {
      clearTimeout(timer);
      const block = out.split(MARK)[1];
      resolve(block === undefined ? null : Object.fromEntries(block.split("\n").flatMap((line) => { const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line); return m ? [[m[1], m[2]]] : []; })));
    };
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    child.stdout?.on("data", (d) => (out += d));
    child.on("error", finish);
    child.on("close", finish);
  });
}
