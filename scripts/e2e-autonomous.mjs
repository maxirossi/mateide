// REAL end-to-end run against the local Ollama (no fake model). Uses temporary folders only.
// Run: node scripts/e2e-autonomous.mjs [model] [--keep-dir <dir>]
// This script stands in for the user and answers every permission request with "allow for this run".
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Engine } from "../src/autonomous/engine.ts";
import { OllamaProvider } from "../src/autonomous/ollama.ts";
import { LinuxSandbox } from "../src/autonomous/sandbox.ts";
import { Store } from "../src/autonomous/store.ts";
import { listFiles } from "../src/autonomous/workspace.ts";

const PROMPT = `Create a simple Python command-line calculator using only the Python standard library.

Implement addition, subtraction, multiplication and division.

Handle division by zero gracefully.

Create a calculator.py file with reusable arithmetic functions and a command-line entry point.

Include a README explaining how to run it.`;

const args = process.argv.slice(2);
const model = args[0] && !args[0].startsWith("--") ? args[0] : "llama3.2:latest";
const keep = args.indexOf("--keep-dir");
const base = keep >= 0 ? resolve(args[keep + 1]) : mkdtempSync(join(tmpdir(), "mateide-e2e-"));
const run = mkdtempSync(join((mkdirSync(base, { recursive: true }), base), "run-"));
const workspace = join(run, "project");
mkdirSync(workspace);
const data = join(run, "data");
const sandbox = new LinuxSandbox();

const engine = new Engine({
  store: new Store(join(data, "ai.sqlite")),
  provider: new OllamaProvider(),
  sandbox,
  dataDir: data,
  onEvent: (e) => {
    console.log(`[${e.timestamp.slice(11, 19)}] ${e.agentId ?? "-"} ${e.type} ${JSON.stringify(e.data).slice(0, 240)}`);
    if (e.type === "permission.requested") setImmediate(() => engine.decide(e.data.requestId, "allow_run"));
  },
});

const started = engine.start({ prompt: PROMPT, workspace, model });
if (!started.ok) throw new Error(started.error);
await engine.wait();
const detail = engine.detail(started.runId);

console.log("\n== SUMMARY");
console.log(JSON.stringify(detail.run.summary, null, 1));
console.log("== USAGE total", JSON.stringify(detail.usage.total));
console.log("== USAGE by agent", JSON.stringify(detail.usage.byAgent));
console.log("== FILES", listFiles(workspace));
for (const f of listFiles(workspace)) console.log(`----- ${f}\n${readFileSync(join(workspace, f), "utf8")}`);

// Independent acceptance checks, not produced by any agent. The generated code still only runs inside the sandbox.
const CHECK = `
import contextlib, io, os, subprocess, sys
sys.path.append(os.getcwd())
def report(name, ok, extra=""):
    print(("PASS " if ok else "FAIL ") + name + (" " + extra if extra else ""))
try:
    with contextlib.redirect_stdout(io.StringIO()):
        import calculator as c
except BaseException as e:
    report("import calculator", False, repr(e)); raise SystemExit(0)
def find(*names):
    for n in names:
        if callable(getattr(c, n, None)):
            return getattr(c, n)
for label, names, args, want in [("2 + 3 = 5", ("add", "addition"), (2, 3), 5), ("10 - 4 = 6", ("subtract", "sub", "subtraction"), (10, 4), 6),
                                 ("6 * 7 = 42", ("multiply", "mul", "multiplication"), (6, 7), 42), ("20 / 4 = 5", ("divide", "div", "division"), (20, 4), 5)]:
    f = find(*names)
    try:
        got = f(*args) if f else None
        report(label, got == want, "" if got == want else "got %r" % (got,))
    except BaseException as e:
        report(label, False, repr(e))
div = find("divide", "div", "division")
try:
    with contextlib.redirect_stdout(io.StringIO()):
        out = div(1, 0)
    report("division by zero handled", True, "returned %r" % (out,))
except ZeroDivisionError:
    report("division by zero handled", False, "unhandled ZeroDivisionError")
except ValueError as e:
    report("division by zero handled", True, "raises ValueError: %s" % e)
except BaseException as e:
    report("division by zero handled", False, repr(e))
report("README exists", any(n.lower().startswith("readme") and os.path.getsize(n) > 0 for n in os.listdir(".")))
r = subprocess.run([sys.executable, "calculator.py"], input="", capture_output=True, text=True, timeout=10)
report("program runs without a traceback", "Traceback" not in r.stderr, "exit %s %s" % (r.returncode, (r.stdout or r.stderr).strip()[-200:]))
# The command line interface is not specified, so these are shown for review instead of judged.
for argv in (["+", "2", "3"], ["add", "2", "3"], ["2", "+", "3"], ["*", "6", "7"]):
    r = subprocess.run([sys.executable, "calculator.py"] + argv, input="", capture_output=True, text=True, timeout=10)
    print("INFO cli %s -> exit %s %s" % (" ".join(argv), r.returncode, (r.stdout or r.stderr).strip()[-160:]))
`;
const checks = await sandbox.python({ cwd: workspace, readOnly: [workspace], args: ["-c", CHECK], timeoutMs: 30_000 });
console.log("== INDEPENDENT CHECKS\n" + checks.stdout + checks.stderr);
console.log("== run folder:", run);
process.exit(detail.run.status === "completed" && !/^FAIL/m.test(checks.stdout) ? 0 : 1);
