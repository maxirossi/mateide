// Tests of tool detection and of the environment given to child processes (src/main/env.ts).
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnv, fallbackDirs, parseShellPath, resolveTool, searchDirs, shimTarget, spawnable } from "../src/main/env.ts";
import { shQuote } from "../src/renderer/suggest.ts";

let n = 0;
const test = (name, fn) => { fn(); n++; console.log(`ok - ${name}`); };
const tmp = mkdtempSync(join(tmpdir(), "mateide-env-"));

test("the login shell PATH is read between the marks, ignoring what the profile prints", () => {
  assert.equal(parseShellPath("hello\nPATH=/no\n__MATEIDE_ENV__\nA=1\nPATH=/a:/b\n__MATEIDE_ENV__\n"), "/a:/b");
  assert.equal(parseShellPath("bash: no job control"), null);
});

test("each OS uses its own delimiter and folders, and the user's PATH goes first", () => {
  assert.equal(searchDirs("linux", { PATH: "/mine" })[0], "/mine");
  const win = searchDirs("win32", { Path: "C:\\a;C:\\b", APPDATA: "C:\\u\\ñandú x\\Roaming" });
  assert.deepEqual(win.slice(0, 2), ["C:\\a", "C:\\b"]);
  assert.ok(win.includes("C:\\u\\ñandú x\\Roaming\\npm"));
  assert.ok(!fallbackDirs("win32", {}, "C:\\u").some((d) => d.startsWith("/")));
});

test("child processes get one PATH and nothing pointing into the AppImage", () => {
  const env = childEnv({}, { PATH: "/tmp/.mount_x:/usr/bin", LD_LIBRARY_PATH: "/tmp/.mount_x/usr/lib", XDG_DATA_DIRS: "/tmp/.mount_x/usr/share:/usr/share", APPDIR: "/tmp/.mount_x", APPIMAGE: "/h/M.AppImage" }, "linux");
  assert.ok(!env.PATH.includes(".mount_x"));
  assert.equal(env.XDG_DATA_DIRS, "/usr/share");
  for (const k of ["LD_LIBRARY_PATH", "APPDIR", "APPIMAGE"]) assert.equal(env[k], undefined);
  const win = childEnv({}, { Path: "C:\\a" }, "win32");
  assert.equal(win.Path, undefined);
  assert.ok(win.PATH.startsWith("C:\\a;"));
});

test("a tool is found in a folder with spaces and accents; a folder or a missing tool is not", () => {
  const dir = join(tmp, "mis herramientas ñ");
  mkdirSync(join(dir, "gh"), { recursive: true });
  // Real files, so this one runs as the system it is on: its path format and its executable names.
  const claude = join(dir, process.platform === "win32" ? "claude.exe" : "claude");
  writeFileSync(claude, "#!/bin/sh\n");
  chmodSync(claude, 0o755);
  const env = { PATH: dir };
  assert.equal(resolveTool("claude", process.platform, env), claude);
  assert.notEqual(resolveTool("gh", process.platform, env), join(dir, "gh"));
  assert.equal(resolveTool("no-such-tool-mateide", process.platform, env), null);
});

test("npm .cmd shims are opened instead of going through cmd.exe", () => {
  const shim = '"%_prog%"  "%dp0%\\node_modules\\pkg\\cli.js" %*';
  assert.equal(shimTarget(shim), "node_modules\\pkg\\cli.js");
  assert.equal(shimTarget('"%~dp0\\bin\\claude.exe" %*'), "bin\\claude.exe");
  const file = join(tmp, "claude.cmd");
  writeFileSync(file, '"%dp0%\\bin\\claude.exe"   %*\r\n');
  assert.deepEqual(spawnable(file, ["-p", "a & b"], "win32"), { file: join(tmp, "bin", "claude.exe"), args: ["-p", "a & b"] });
  assert.deepEqual(spawnable("/usr/bin/claude", ["x"], "linux"), { file: "/usr/bin/claude", args: ["x"] });
});

test("npm's own launcher, which the generic shim reading does not cover, runs its script with node", () => {
  const dir = join(tmp, "nodejs");
  mkdirSync(join(dir, "node_modules", "npm", "bin"), { recursive: true });
  writeFileSync(join(dir, "node.exe"), "");
  writeFileSync(join(dir, "node_modules", "npm", "bin", "npm-cli.js"), "");
  writeFileSync(join(dir, "npm.cmd"), 'SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\r\n"%NODE_EXE%" "%NPM_CLI_JS%" %*\r\n');
  assert.deepEqual(spawnable(join(dir, "npm.cmd"), ["--version"], "win32"), { file: join(dir, "node.exe"), args: [join(dir, "node_modules", "npm", "bin", "npm-cli.js"), "--version"] });
});

test("quoting follows the shell of the platform", () => {
  assert.equal(shQuote("it's $HOME", "linux"), `'it'\\''s $HOME'`);
  assert.equal(shQuote("it's $HOME", "win32"), "'it''s $HOME'");
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${n} tests passed`);
