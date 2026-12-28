// Deterministic quality gates: pure judgements over what was read and executed. Nothing here asks a model.
import { sha256 } from "./workspace.ts";

export interface FileAnalysis {
  error: { line: number; msg: string } | null;
  functions: { name: string; start: number; end: number; stub: boolean; signature: string }[];
  guard: { line: number; trivial: boolean } | null;
  external: string[];
  /** Modules used as `name.something` that the file never imports. */
  unimported?: string[];
}

export interface Finding {
  gate: 1 | 2 | 3 | 4 | 5 | 6;
  code: string;
  requirementIds: string[];
  file: string;
  line: number | null;
  message: string;
  /** Function to rewrite when the problem is inside one. */
  symbol: string | null;
  /** Where the problem shows, when `file` (the one to change) is another. */
  detectedIn?: string;
  relatedFiles?: string[];
}

export const finding = (f: Partial<Finding> & Pick<Finding, "gate" | "code" | "file" | "message">): Finding => ({ requirementIds: [], line: null, symbol: null, ...f });

/** Identifies a problem across attempts. The message is left out: it changes with every wrong value or moved line. */
export const fingerprint = (f: Finding): string => {
  // A request that fails is the same problem whichever file gets blamed for it; so is a problem re-routed elsewhere.
  const where = /^(api|route)_/.test(f.code) ? "" : (f.detectedIn ?? f.file);
  return sha256(`${f.gate}|${f.code}|${where}|${f.symbol ?? ""}`).slice(0, 16);
};

/** Parses only: the analysed code is never imported or run. */
export const ANALYSIS_SCRIPT = String.raw`
import ast, builtins, json, sys
std = set(sys.stdlib_module_names)
local = {p.rsplit("/", 1)[-1][:-3] for p in sys.argv[1:]} | {p.split("/")[0] for p in sys.argv[1:] if "/" in p}
def doc(s):
    return isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant) and isinstance(s.value.value, str)
def empty(s):
    if isinstance(s, ast.Pass) or doc(s):
        return True
    if isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant) and s.value.value is Ellipsis:
        return True
    if isinstance(s, ast.Raise) and s.exc is not None:
        e = s.exc.func if isinstance(s.exc, ast.Call) else s.exc
        return getattr(e, "id", "") == "NotImplementedError"
    return False
def is_guard(n):
    t = getattr(n, "test", None)
    return (isinstance(n, ast.If) and isinstance(t, ast.Compare) and getattr(t.left, "id", "") == "__name__"
            and isinstance(t.comparators[0], ast.Constant) and t.comparators[0].value == "__main__")
out = {}
for path in sys.argv[1:]:
    r = {"error": None, "functions": [], "guard": None, "external": []}
    out[path] = r
    try:
        tree = ast.parse(open(path, encoding="utf-8").read(), path)
    except (SyntaxError, ValueError) as e:
        r["error"] = {"line": getattr(e, "lineno", 0) or 0, "msg": str(getattr(e, "msg", e))}
        continue
    abstract = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.ClassDef) and any(getattr(b, "id", getattr(b, "attr", "")) in ("Protocol", "ABC") for b in node.bases):
            abstract.update(id(x) for x in node.body)
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            marked = any(getattr(d, "id", getattr(d, "attr", "")) in ("abstractmethod", "overload") for d in node.decorator_list)
            stub = all(empty(s) for s in node.body) and not marked and id(node) not in abstract and not node.name.startswith("__")
            r["functions"].append({"name": node.name, "start": min([node.lineno] + [d.lineno for d in node.decorator_list]), "end": node.end_lineno,
                                   "stub": stub, "signature": f"def {node.name}({ast.unparse(node.args)})"})
        if isinstance(node, ast.Import):
            names = [a.name for a in node.names]
        elif isinstance(node, ast.ImportFrom) and node.level == 0:
            names = [node.module or ""]
        else:
            continue
        r["external"] += [n for n in names if n.split(".")[0] not in std and n.split(".")[0] not in local]
    bound = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            bound.update((a.asname or a.name).split(".")[0] for a in node.names)
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            bound.add(node.id)
        elif isinstance(node, ast.arg):
            bound.add(node.arg)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            bound.add(node.name)
    bound.update(n.name for n in ast.walk(tree) if isinstance(n, ast.ExceptHandler) and n.name)
    # A star import can define any name, so nothing can be said about such a file.
    star = any(a.name == "*" for n in ast.walk(tree) if isinstance(n, ast.ImportFrom) for a in n.names)
    r["unimported"] = [] if star else sorted({n.value.id for n in ast.walk(tree) if isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name)
                              and n.value.id not in bound and not n.value.id.startswith("__") and not hasattr(builtins, n.value.id)})
    for node in tree.body:
        if is_guard(node):
            r["guard"] = {"line": node.lineno, "trivial": all(empty(s) or isinstance(s, (ast.Import, ast.ImportFrom, ast.FunctionDef)) for s in node.body)}
print(json.dumps(out))
`;

/** The file the person runs: one they named, else one with a real main block. */
export function entryPoint(analysis: Record<string, FileAnalysis>, preferred: string[]): string | null {
  const real = Object.keys(analysis).filter((p) => analysis[p].guard && !analysis[p].guard!.trivial && !/(^|\/)tests?\//.test(p));
  return real.find((p) => preferred.includes(p)) ?? real.find((p) => !/(^|\/)src\//.test(p)) ?? real[0] ?? null;
}

/** Commands in a README that run a Python file of the project. Lines with placeholders are not commands. */
export function documentedCommands(readme: string): { file: string; args: string[] }[] {
  const out: { file: string; args: string[] }[] = [];
  let fenced = false;
  for (const raw of readme.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      fenced = !fenced;
      continue;
    }
    // Inside a block the line is the command; in prose it must be marked as code.
    const candidates = fenced ? [line] : [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    for (const c of candidates) {
      const match = /^(?:\$\s*)?python3?\s+((?:\.\/)?[\w./-]+\.py)((?:\s+(?:"[^"]*"|'[^']*'|[^\s"'`|&;<>()[\]{}$#]+))*)\s*(?:#.*)?$/.exec(c);
      if (match) out.push({ file: match[1].replace(/^\.\//, ""), args: [...match[2].matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]) });
    }
  }
  return out;
}

export interface Execution { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }

/** Why a run of the program does not count as working, or null. */
export function executionProblem(r: Execution, expect: string | null): string | null {
  if (r.timedOut) return "it did not finish (it may be waiting for input that was not given)";
  const last = r.stderr.trim().split("\n").pop() ?? "";
  if (/Traceback \(most recent call last\)/.test(r.stderr)) return `it crashed: ${last}`;
  if (r.exitCode !== 0) return `it exited with code ${r.exitCode}: ${last || r.stdout.trim().split("\n").pop() || "no output"}`;
  if (!r.stdout.trim()) return "it printed nothing";
  const found = expect !== null && (r.stdout.match(/-?\d+(\.\d+)?/g) ?? []).some((x) => Math.abs(Number(x) - Number(expect)) < 1e-9);
  if (expect !== null && (Number.isFinite(Number(expect)) ? !found : !r.stdout.includes(expect))) return `its output does not contain ${JSON.stringify(expect)}; it printed ${JSON.stringify(r.stdout.trim().slice(0, 160))}`;
  return null;
}

/**
 * The value a command must print, taken only from a unit test that already passes for the same function and arguments
 * (`add 2 3` and `add(2, 3) == 5`). No model is asked what the output should be: an invented answer would be coded in.
 */
export function verifiedResult(args: string[], passing: { call: string; expected: string }[]): string | null {
  const words = args.filter((a) => !a.startsWith("--"));
  for (const { call, expected } of passing) {
    const match = /^(\w+)\((.*)\)$/.exec(call.trim());
    if (!match || !Number.isFinite(Number(expected))) continue;
    const given = match[2].split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    const rest = [...words];
    const at = rest.findIndex((w) => w === match[1]);
    if (at < 0) continue;
    rest.splice(at, 1);
    if (rest.length === given.length && rest.every((w, i) => w === given[i] || (w !== "" && Number(w) === Number(given[i])))) return expected;
  }
  return null;
}

/** Files a program creates while running are data, not something to deliver. */
export const isRuntimeData = (file: string, requirement: string): boolean =>
  /\.(db|sqlite3?|csv|log)$/i.test(file) || (/\.json$/i.test(file) && /\b(stor|sav|persist|guard|almacen)\w*/i.test(requirement));
