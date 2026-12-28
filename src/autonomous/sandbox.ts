// Isolation for model-generated code on Linux, without privileges or user namespaces (Ubuntu's AppArmor blocks them for
// bubblewrap): Landlock limits the filesystem and signals, seccomp removes sockets and metadata changes, rlimits bound
// resources. A trusted Python launcher applies them and then execs. If any piece is missing nothing runs.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestEvidence } from "./types.ts";

const PYTHON = "/usr/bin/python3";
const MAX_OUTPUT = 16_000;

const LAUNCHER = String.raw`
import ctypes, json, os, resource, struct, sys

def unavailable(why):
    sys.stderr.write("SANDBOX_UNAVAILABLE: " + why + "\n")
    os._exit(125)

cfg = json.loads(sys.argv[1])
argv = sys.argv[2:]
if os.uname().machine != "x86_64":
    unavailable("only x86_64 is supported")
libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long

abi = libc.syscall(ctypes.c_long(444), None, ctypes.c_long(0), ctypes.c_long(1))
if abi < 6:
    unavailable("Landlock ABI 6 or newer is required (found %d)" % abi)

EXECUTE, WRITE_FILE, READ_FILE, READ_DIR = 1, 2, 4, 8
REMOVE_DIR, REMOVE_FILE, MAKE_DIR, MAKE_REG = 16, 32, 128, 256
REFER, TRUNCATE, IOCTL_DEV = 8192, 16384, 32768
ALL_FS = (1 << 16) - 1
RO = EXECUTE | READ_FILE | READ_DIR
RW = RO | WRITE_FILE | REMOVE_DIR | REMOVE_FILE | MAKE_DIR | MAKE_REG | TRUNCATE | REFER
FILE_ONLY = EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE | IOCTL_DEV

attr = struct.pack("=QQQ", ALL_FS, 1 | 2, 1 | 2)
ruleset = libc.syscall(ctypes.c_long(444), attr, ctypes.c_long(len(attr)), ctypes.c_long(0))
if ruleset < 0:
    unavailable("cannot create the Landlock ruleset")

def allow(path, access):
    try:
        fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
    except OSError:
        return
    if not os.path.isdir(path):
        access &= FILE_ONLY
    rule = struct.pack("=Qi", access, fd)
    if libc.syscall(ctypes.c_long(445), ctypes.c_long(ruleset), ctypes.c_long(1), rule, ctypes.c_long(0)) != 0:
        unavailable("cannot add a Landlock rule for " + path)
    os.close(fd)

for p in ["/usr", "/lib", "/lib64", "/bin", "/etc/ld.so.cache", "/etc/localtime", "/etc/mime.types", "/dev/urandom", "/dev/zero"]:
    allow(p, RO)
allow("/dev/null", READ_FILE | WRITE_FILE)
for p in cfg["ro"]:
    allow(p, RO)
for p in cfg["rw"]:
    allow(p, RW)

threads = 0
for pid in os.listdir("/proc"):
    if pid.isdigit():
        try:
            if os.stat("/proc/" + pid).st_uid == os.getuid():
                threads += len(os.listdir("/proc/%s/task" % pid))
        except OSError:
            pass

def limit(which, value):
    hard = resource.getrlimit(which)[1]
    if hard != resource.RLIM_INFINITY:
        value = min(value, hard)
    resource.setrlimit(which, (value, value))

limit(resource.RLIMIT_AS, 1 << 30)
limit(resource.RLIMIT_CPU, cfg["cpu"])
limit(resource.RLIMIT_FSIZE, 10 << 20)
limit(resource.RLIMIT_NOFILE, 128)
limit(resource.RLIMIT_CORE, 0)
limit(resource.RLIMIT_NPROC, threads + cfg.get("threads", 64))

if libc.prctl(38, ctypes.c_ulong(1), ctypes.c_ulong(0), ctypes.c_ulong(0), ctypes.c_ulong(0)) != 0:
    unavailable("cannot set no_new_privs")
if libc.syscall(ctypes.c_long(446), ctypes.c_long(ruleset), ctypes.c_long(0)) != 0:
    unavailable("cannot enforce Landlock")

# sockets, tracing, leaving the process group, file metadata, SysV/POSIX IPC, namespaces, keyrings, io_uring
DENIED = [41, 42, 43, 49, 50, 288, 101, 310, 311, 109, 112,
          90, 91, 92, 93, 94, 132, 235, 260, 261, 268, 280, 452,
          188, 189, 190, 197, 198, 199, 463, 466, 469,
          29, 30, 31, 64, 65, 66, 68, 69, 70, 71, 240, 241,
          155, 161, 165, 166, 272, 308, 248, 249, 250, 298, 321, 323,
          141, 142, 144, 203, 251, 424, 425, 426, 427, 438]
LD, JEQ, JGE, RET = 0x20, 0x15, 0x35, 0x06
ALLOW, EPERM, KILL = 0x7FFF0000, 0x00050001, 0x80000000
ins = lambda code, k, jt=0, jf=0: struct.pack("=HBBI", code, jt, jf, k)
prog = [ins(LD, 4), ins(JEQ, 0xC000003E, 1, 0), ins(RET, KILL), ins(LD, 0), ins(JGE, 0x40000000, 0, 1), ins(RET, EPERM)]
for nr in DENIED:
    prog += [ins(JEQ, nr, 0, 1), ins(RET, EPERM)]
# prlimit64 only on itself
prog += [ins(JEQ, 302, 0, 4), ins(LD, 16), ins(JEQ, 0, 0, 1), ins(RET, ALLOW), ins(RET, EPERM)]
prog.append(ins(RET, ALLOW))
code = ctypes.create_string_buffer(b"".join(prog))

class Fprog(ctypes.Structure):
    _fields_ = [("len", ctypes.c_ushort), ("filter", ctypes.c_void_p)]

fprog = Fprog(len(prog), ctypes.cast(code, ctypes.c_void_p))
if libc.prctl(22, ctypes.c_ulong(2), ctypes.byref(fprog), ctypes.c_ulong(0), ctypes.c_ulong(0)) != 0:
    unavailable("cannot install the seccomp filter")

os.chdir(cfg["cwd"])
os.execv(argv[0], argv)
`;

/** unittest runner that reports counts on fd 3. Workspace modules go last on sys.path so they cannot shadow the stdlib. */
const HARNESS = String.raw`
import json, os, sys, unittest
tests, workspace = sys.argv[1], sys.argv[2]
sys.path.append(workspace)
sys.path.append(os.path.join(workspace, "src"))
sys.path.append(tests)
suite = unittest.TestLoader().discover(tests, pattern="test_*.py", top_level_dir=tests)
result = unittest.TextTestRunner(stream=sys.stderr, verbosity=2).run(suite)
problems = [{"test": t.id(), "detail": d[-900:]} for t, d in (result.failures + result.errors)[:20]]
os.write(3, json.dumps({"run": result.testsRun, "failed": len(result.failures) + len(result.unexpectedSuccesses),
                        "errors": len(result.errors), "skipped": len(result.skipped), "problems": problems}).encode())
`;

export interface ExecResult { exitCode: number | null; stdout: string; stderr: string; report: string; timedOut: boolean; aborted: boolean; unavailable: string | null; durationMs: number }
export interface ExecOptions { cwd: string; readOnly: string[]; args: string[]; timeoutMs: number; signal?: AbortSignal; stdin?: string; writable?: string[] }

export interface Sandbox {
  probe(): Promise<{ ok: true; detail: string } | { ok: false; error: string }>;
  /** Runs `python3 -I -B <args>` isolated. Everything but a private scratch folder is read-only. */
  python(o: ExecOptions): Promise<ExecResult>;
}

export class LinuxSandbox implements Sandbox {
  private probed: Promise<{ ok: true; detail: string } | { ok: false; error: string }> | null = null;

  probe(): Promise<{ ok: true; detail: string } | { ok: false; error: string }> {
    this.probed ??= (async () => {
      if (process.platform !== "linux") return { ok: false as const, error: "Safe execution of generated code is only implemented on Linux." };
      // Proves the two boundaries that matter: no socket and no reading outside the allowed folders.
      const check = "import socket\ntry:\n socket.socket(); print('net')\nexcept PermissionError: print('nonet')\ntry:\n open('/etc/passwd'); print('fs')\nexcept PermissionError: print('nofs')";
      const r = await this.run({ cwd: "/", readOnly: [], args: ["-c", check], timeoutMs: 10_000 });
      return r.exitCode === 0 && r.stdout.trim() === "nonet\nnofs"
        ? { ok: true as const, detail: "Landlock + seccomp + rlimits" }
        : { ok: false as const, error: r.unavailable ?? (r.stderr.trim().slice(0, 300) || "The isolation self-test failed.") };
    })();
    return this.probed;
  }

  async python(o: ExecOptions): Promise<ExecResult> {
    const ready = await this.probe();
    if (!ready.ok) return { exitCode: null, stdout: "", stderr: "", report: "", timedOut: false, aborted: false, unavailable: ready.error, durationMs: 0 };
    return this.run(o);
  }

  private run(o: ExecOptions): Promise<ExecResult> {
    const scratch = mkdtempSync(join(tmpdir(), "mate-sbx-"));
    const cfg = { cwd: o.cwd, ro: o.readOnly, rw: [scratch, ...(o.writable ?? [])], cpu: Math.ceil(o.timeoutMs / 1000) + 1 };
    const started = Date.now();
    return new Promise((done) => {
      const child = spawn(PYTHON, ["-I", "-B", "-c", LAUNCHER, JSON.stringify(cfg), PYTHON, "-I", "-B", ...o.args], {
        env: { PATH: "/usr/bin:/bin", HOME: scratch, TMPDIR: scratch, LANG: "C.UTF-8" },
        stdio: ["pipe", "pipe", "pipe", "pipe"],
        detached: true, // own process group; setsid/setpgid are denied inside, so killing it reaches every descendant
      });
      const out = ["", "", ""];
      let timedOut = false;
      let aborted = false;
      const kill = () => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      };
      const onAbort = () => {
        aborted = true;
        kill();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, o.timeoutMs);
      if (o.signal?.aborted) onAbort();
      else o.signal?.addEventListener("abort", onAbort, { once: true });
      [1, 2, 3].forEach((fd, i) => child.stdio[fd]?.on("data", (d: Buffer) => (out[i] = (out[i] + d.toString()).slice(-MAX_OUTPUT))));
      child.stdin?.on("error", () => { /* the program may exit without reading */ });
      child.stdin?.end(o.stdin ?? "");
      let finished = false;
      const finish = (exitCode: number | null, spawnError: string | null) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        o.signal?.removeEventListener("abort", onAbort);
        kill();
        rmSync(scratch, { recursive: true, force: true });
        const unavailable = spawnError ?? (exitCode === 125 && out[1].startsWith("SANDBOX_UNAVAILABLE") ? out[1].trim() : null);
        done({ exitCode, stdout: out[0], stderr: out[1], report: out[2], timedOut, aborted, unavailable, durationMs: Date.now() - started });
      };
      child.on("exit", () => setTimeout(kill, 100)); // a grandchild holding the pipes must not keep us waiting
      child.on("close", (code) => finish(code, null));
      child.on("error", (e) => finish(null, e.message));
    });
  }
}

export interface ConfinedProcess {
  report(on: (chunk: string) => void): void;
  stderr(on: (chunk: string) => void): void;
  write(text: string): void;
  closed: Promise<number | null>;
  kill(): void;
}

/** A long-lived confined process, under the same launcher and limits as every other execution. The thread limit counts
 * all threads of the user, so it needs room for what starts while the server runs (a browser, for instance). */

export function spawnConfined(o: ExecOptions): ConfinedProcess {
  const scratch = mkdtempSync(join(tmpdir(), "mate-sbx-"));
  const cfg = { cwd: o.cwd, ro: o.readOnly, rw: [scratch, ...(o.writable ?? [])], cpu: Math.ceil(o.timeoutMs / 1000) + 1, threads: 2048 };
  const child = spawn(PYTHON, ["-I", "-B", "-c", LAUNCHER, JSON.stringify(cfg), PYTHON, "-I", "-B", "-u", ...o.args], {
    env: { PATH: "/usr/bin:/bin", HOME: scratch, TMPDIR: scratch, LANG: "C.UTF-8" },
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    detached: true,
  });
  const kill = () => {
    try {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  };
  const timer = setTimeout(kill, o.timeoutMs);
  o.signal?.addEventListener("abort", kill, { once: true });
  child.stdout?.resume();
  child.stdin?.on("error", () => { /* it may die first */ });
  const closed = new Promise<number | null>((done) => {
    child.on("close", (code) => done(code));
    child.on("error", () => done(null));
  }).finally(() => {
    clearTimeout(timer);
    rmSync(scratch, { recursive: true, force: true });
  });
  return {
    report: (on) => void child.stdio[3]?.on("data", (d: Buffer) => on(d.toString())),
    stderr: (on) => void child.stderr?.on("data", (d: Buffer) => on(d.toString())),
    write: (text) => void child.stdin?.write(text),
    closed,
    kill,
  };
}

export const harnessArgs = (testsDir: string, workspace: string): string[] => ["-c", HARNESS, testsDir, workspace];

/** Evidence comes from the process: exit code plus the harness report. No report means the run did not finish. */
export function testEvidence(r: ExecResult): TestEvidence {
  type Report = { run: number; failed: number; errors: number; skipped: number; problems: TestEvidence["problems"] };
  const report = ((): Report | null => {
    try {
      return JSON.parse(r.report) as Report;
    } catch {
      return null;
    }
  })();
  const base = { exitCode: r.exitCode, timedOut: r.timedOut };
  if (!report || r.exitCode !== 0 || r.timedOut) {
    const detail = r.timedOut ? "The tests timed out." : (r.stderr.trim().slice(-900) || "The test process ended without a report.");
    return { ...base, testsRun: 0, passed: 0, failed: 0, errors: 1, skipped: 0, problems: [{ test: "test-run", detail }] };
  }
  const passed = Math.max(0, report.run - report.failed - report.errors - report.skipped);
  return { ...base, testsRun: report.run, passed, failed: report.failed, errors: report.errors, skipped: report.skipped, problems: report.problems };
}

/** Zero executed tests is never a success. */
export const testsSucceeded = (e: TestEvidence): boolean => e.exitCode === 0 && !e.timedOut && e.testsRun > 0 && e.passed > 0 && e.failed === 0 && e.errors === 0 && e.skipped === 0;

