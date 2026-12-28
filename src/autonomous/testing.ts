// Runs the suites of a plan inside the sandbox and says, for each, one of four things. Only PASSED counts.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { unsupportedReason, type SmokeLevel, type Runner, type SandboxCapabilities, type TestLevel } from "./capabilities.ts";
import type { Sandbox } from "./sandbox.ts";

export type SuiteOutcome = "PASSED" | "FAILED" | "NOT_RUN" | "UNSUPPORTED_ENVIRONMENT";
export interface Suite {
  id: string;
  /** Module name relative to `dir`, e.g. "tests.test_api". */
  module: string;
  level: TestLevel;
  runner: Runner;
  mandatory: boolean;
  criteria: string[];
  /** Written by QA, kept outside the workspace where no developer can change it. */
  protected?: boolean;
  /** A candidate for gate G10. The mark proves nothing: what counts is what the run demonstrates. */
  smoke?: boolean;
}
export interface SuiteResult {
  suiteId: string; level: TestLevel; runner: Runner; mandatory: boolean; outcome: SuiteOutcome;
  total: number; passed: number; failed: number; errors: number; skipped: number; unsupported: number; notRun: number;
  exitCode: number | null; timedOut: boolean; detail: string;
  /** Changes when the suite stops being the same check. */
  identity: string;
  cases: Record<string, CaseOutcome>;
  demonstrated: SmokeLevel | null;
  /** Set when read back from the database. */
  resultId?: string; executionId?: string; revisionId?: string;
}
export type CaseOutcome = "passed" | "failed" | "error" | "skipped" | "unsupported" | "not_run";

export function suiteIdentity(s: Suite, protectedDir?: string): string {
  let content: string | null = null;
  if (s.protected && protectedDir) {
    try {
      content = readFileSync(join(protectedDir, `${s.module.replaceAll(".", "/")}.py`), "utf8");
    } catch {
      content = null;
    }
  }
  return createHash("sha256").update(JSON.stringify([s.id, s.module, s.level, s.runner, !!s.protected, content])).digest("hex");
}

// Tests and product share this process, so the report line carries a nonce and a missing or second report is a failure.
const HARNESS = String.raw`
import http.server, json, os, socket, sys, unittest
root, module, workspace, nonce = sys.argv[1], sys.argv[2], os.path.realpath(sys.argv[3]), sys.stdin.readline().strip()
sys.path.insert(0, root)

current, denied, blocked = [None], set(), [False]
_init = socket.socket.__init__
def guarded(self, *args, **kwargs):
    try:
        _init(self, *args, **kwargs)
    except PermissionError:
        blocked[0] = True
        denied.add(current[0])
        raise
socket.socket.__init__ = guarded

def product(module_name):
    path = getattr(sys.modules.get(module_name), "__file__", None)
    if not path:
        return False
    path = os.path.realpath(path)
    if not path.startswith(workspace + os.sep):
        return False
    parts = os.path.relpath(path, workspace).split(os.sep)
    return "tests" not in parts and "test" not in parts and not parts[-1].startswith("test_")

# Smoke evidence is observed, not declared: a handler of the product answered while a test was running.
answered = set()
_send = http.server.BaseHTTPRequestHandler.send_response
def observed(self, code, *args, **kwargs):
    if current[0] and code < 400 and any(product(c.__module__) for c in type(self).__mro__):
        answered.add(current[0])
    return _send(self, code, *args, **kwargs)
http.server.BaseHTTPRequestHandler.send_response = observed

def flatten(suite):
    for t in suite:
        yield from flatten(t) if isinstance(t, unittest.TestSuite) else [t]

class Result(unittest.TextTestResult):
    seen = {}
    def startTest(self, test):
        current[0] = test.id()
        super().startTest(test)
    def stopTest(self, test):
        super().stopTest(test)
        current[0] = None
    def addSuccess(self, test):
        self.seen.setdefault(test.id(), "passed"); super().addSuccess(test)
    def addFailure(self, test, err):
        self.seen[test.id()] = "failed"; super().addFailure(test, err)
    def addError(self, test, err):
        self.seen[test.id()] = "error"; super().addError(test, err)
    def addSkip(self, test, reason):
        self.seen[test.id()] = "skipped"; super().addSkip(test, reason)
    def addExpectedFailure(self, test, err):
        self.seen[test.id()] = "skipped"; super().addExpectedFailure(test, err)
    def addUnexpectedSuccess(self, test):
        self.seen[test.id()] = "failed"; super().addUnexpectedSuccess(test)
    def addSubTest(self, test, subtest, err):
        if err is not None:
            self.seen[test.id()] = "failed"
        super().addSubTest(test, subtest, err)

try:
    suite = unittest.defaultTestLoader.loadTestsFromName(module)
except PermissionError:
    if not blocked[0]:
        raise
    # Importing the module already needs a socket: none of it ran.
    os.write(3, (json.dumps({"nonce": nonce, "total": 1, "passed": 0, "failed": 0, "errors": 0, "skipped": 0, "notRun": 0, "unsupported": 1,
                             "setupErrors": 0, "blocked": True, "detail": "the module needs a socket to be imported", "cases": {}, "demonstrated": None}) + "\n").encode())
    sys.exit(0)
ids = [t.id() for t in flatten(suite)]
result = unittest.TextTestRunner(stream=sys.stderr, resultclass=Result).run(suite)
seen = Result.seen
# A socket refused during a test, or outside any test (class or module setup): that work did not really run.
unsupported = [i for i in ids if i in denied or (i not in seen and blocked[0])]
rest = [i for i in ids if i not in unsupported]
count = lambda s: sum(1 for i in rest if seen.get(i) == s)
problems = (result.errors + result.failures)[:3]
outcomes = {i: "unsupported" if i in unsupported else seen.get(i, "not_run") for i in ids}
# The report has a size limit: the failures go first, and what does not fit cannot be referenced.
cases, size = {}, 0
for i in sorted(outcomes, key=lambda i: (outcomes[i] == "passed", i)):
    size += len(json.dumps(i)) + 16
    if size > 9000:
        break
    cases[i] = outcomes[i]
passed = {i for i in rest if seen.get(i) == "passed"}
demonstrated = "IN_PROCESS" if answered & passed else "MODULE_IMPORT" if passed and any(product(m) for m in list(sys.modules)) else None
report = {"nonce": nonce, "total": len(ids), "passed": count("passed"), "failed": count("failed"), "errors": count("error"),
          "skipped": count("skipped"), "notRun": sum(1 for i in rest if i not in seen), "unsupported": len(unsupported),
          "setupErrors": sum(1 for t, _ in result.errors if t.id() not in ids and not blocked[0]), "blocked": blocked[0],
          "detail": " | ".join(d.strip().splitlines()[-1][:200] for _, d in problems),
          "cases": cases, "demonstrated": demonstrated}
os.write(3, (json.dumps(report) + "\n").encode())
`;

interface Report { nonce: string; total: number; passed: number; failed: number; errors: number; skipped: number; notRun: number; unsupported: number; setupErrors: number; blocked: boolean; detail: string; cases: Record<string, CaseOutcome>; demonstrated: SmokeLevel | null }

export interface SuiteRun { sandbox: Sandbox; capabilities: SandboxCapabilities; workspace: string; /** Where protected suites live. */ protectedDir?: string; timeoutMs?: number; signal?: AbortSignal }

export async function runSuite(suite: Suite, run: SuiteRun): Promise<SuiteResult> {
  const base = { suiteId: suite.id, level: suite.level, runner: suite.runner, mandatory: suite.mandatory, total: 0, passed: 0, failed: 0, errors: 0, skipped: 0, unsupported: 0, notRun: 0, exitCode: null, timedOut: false, identity: suiteIdentity(suite, run.protectedDir), cases: {}, demonstrated: null };
  const cannot = unsupportedReason(run.capabilities, suite.level, suite.runner);
  if (cannot) return { ...base, outcome: "UNSUPPORTED_ENVIRONMENT", detail: cannot };
  const root = suite.protected ? run.protectedDir : run.workspace;
  if (!root || !/^[A-Za-z_][\w.]{0,200}$/.test(suite.module)) return { ...base, outcome: "NOT_RUN", detail: "The suite has no folder or a bad module name." };
  const nonce = randomBytes(16).toString("hex");
  const r = await run.sandbox.python({
    cwd: run.workspace, readOnly: [run.workspace, ...(suite.protected ? [root] : [])], stdin: `${nonce}\n`, timeoutMs: run.timeoutMs ?? 60_000, signal: run.signal,
    // The protected folder goes first on the path, the workspace after it.
    args: ["-c", suite.protected ? `import sys; sys.path.append(${JSON.stringify(run.workspace)})\n${HARNESS}` : HARNESS, root, suite.module, run.workspace],
  });
  const end = { ...base, exitCode: r.exitCode, timedOut: r.timedOut };
  if (r.unavailable) return { ...end, outcome: "UNSUPPORTED_ENVIRONMENT", detail: r.unavailable };
  let report: Report | null = null;
  try {
    const lines = r.report.trim().split("\n");
    const data = JSON.parse(lines[0]) as Report;
    if (lines.length === 1 && data.nonce === nonce) report = data;
  } catch {
    /* no usable report */
  }
  if (!report) return { ...end, outcome: "FAILED", errors: 1, detail: r.timedOut ? "The tests timed out." : `The tests left no valid report. ${r.stderr.trim().slice(-300)}` };
  const { nonce: _n, setupErrors, blocked, detail, cases, demonstrated, ...counts } = report;
  const bad = counts.failed + counts.errors + setupErrors;
  const outcome: SuiteOutcome =
    r.exitCode !== 0 || r.timedOut || bad > 0 ? "FAILED"
      : counts.unsupported > 0 || blocked ? "UNSUPPORTED_ENVIRONMENT"
        : counts.total === 0 || counts.passed === 0 || counts.skipped > 0 || counts.notRun > 0 ? "NOT_RUN"
          : "PASSED";
  return { ...end, ...counts, cases, demonstrated: outcome === "PASSED" ? demonstrated : null, errors: counts.errors + setupErrors, outcome, detail: outcome === "UNSUPPORTED_ENVIRONMENT" ? `${counts.unsupported} test(s) need sockets. ${detail}` : detail };
}

/** G2 for Python: every file compiles. Nothing is imported or run. */
export async function checkSyntax(run: SuiteRun, files: string[]): Promise<{ ok: boolean; checked: number; detail: string }> {
  const python = files.filter((f) => f.endsWith(".py"));
  const code = "import json, sys\nbad = []\nfor path in json.loads(sys.stdin.read()):\n    try:\n        compile(open(path, 'rb').read(), path, 'exec')\n    except (SyntaxError, ValueError, OSError) as e:\n        bad.append(f'{path}: {e}')\nprint('\\n'.join(bad[:10]))\nsys.exit(1 if bad else 0)";
  const r = await run.sandbox.python({ cwd: run.workspace, readOnly: [run.workspace], args: ["-c", code], stdin: JSON.stringify(python), timeoutMs: run.timeoutMs ?? 30_000, signal: run.signal });
  return { ok: r.exitCode === 0 && !r.unavailable, checked: python.length, detail: (r.unavailable ?? (r.stdout.trim() || r.stderr.trim())).slice(0, 600) };
}
