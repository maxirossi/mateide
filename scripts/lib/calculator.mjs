// Acceptance fixtures: the calculator requirement, a correct implementation, one controlled defect per scenario and
// independent checks. Calculator knowledge lives here, never in the engine. Only tests import this file.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createProject } from "../../src/project/initializer.ts";
import { sha256 } from "../../src/autonomous/workspace.ts";

export const PROMPT = `Create a simple Python command-line calculator using only the Python standard library.

Implement addition, subtraction, multiplication and division.

Handle division by zero gracefully.

Create a calculator.py file with reusable arithmetic functions and a command-line entry point.

Include a README explaining how to run it.`;

export const GOOD = `import argparse


def add(a, b):
    return a + b


def subtract(a, b):
    return a - b


def multiply(a, b):
    return a * b


def divide(a, b):
    if b == 0:
        return "Error: division by zero"
    return a / b


def main():
    parser = argparse.ArgumentParser(description="Calculator")
    parser.add_argument("operation", choices=["add", "subtract", "multiply", "divide"])
    parser.add_argument("a", type=float)
    parser.add_argument("b", type=float)
    args = parser.parse_args()
    operations = {"add": add, "subtract": subtract, "multiply": multiply, "divide": divide}
    print(operations[args.operation](args.a, args.b))


if __name__ == "__main__":
    main()
`;

export const README = `# Calculator

A command-line calculator: add, subtract, multiply and divide two numbers.

## Usage

\`\`\`sh
python3 calculator.py add 2 3
python3 calculator.py divide 1 0
\`\`\`
`;

const replace = (from, to) => {
  if (!GOOD.includes(from)) throw new Error(`fixture out of date: ${from}`);
  return GOOD.replace(from, to);
};

/** `code` replaces calculator.py; `readme: null` keeps the generic README of the template. */
export const SCENARIOS = {
  A: { name: "incorrect addition", code: replace("return a + b", "return a - b"), readme: README },
  B: { name: "unhandled division by zero", code: replace('    if b == 0:\n        return "Error: division by zero"\n', ""), readme: README },
  C: { name: "Python syntax error", code: replace("def multiply(a, b):", "def multiply(a, b)"), readme: README },
  D: { name: "empty command-line entry point", code: `${GOOD.slice(0, GOOD.indexOf("def main():"))}if __name__ == "__main__":\n    pass\n`, readme: README },
  E: { name: "README left as the template", code: GOOD, readme: null },
};

/** A project made by MateIDE whose implementation already exists with the given content. */
export function calculatorProject(parent, name, scenario, model) {
  const made = createProject({ name, description: "A calculator", parent, template: "python-cli", git: false, branch: "main", agents: ["mate-python"], model, numCtx: 4096, profile: "standard", instructions: false, conventions: false, includeAgents: false }, [], join(parent, "..", "home"));
  if (!made.ok) throw new Error(made.error);
  const root = made.record.path;
  writeFileSync(join(root, "calculator.py"), scenario.code);
  if (scenario.readme !== null) writeFileSync(join(root, "README.md"), scenario.readme);
  // The record lists the file as part of the project; the README hash stays that of the generated template.
  made.record.manifest["calculator.py"] = sha256(scenario.code);
  return made.record;
}

/** What a finished calculator must do, checked without the engine or its tests, inside the sandbox. */
export async function independentChecks(sandbox, root) {
  const run = async (args) => sandbox.python({ cwd: root, readOnly: [root], args, timeoutMs: 20_000 });
  const probe = `
import sys
sys.path.insert(0, ".")
import calculator as c
def fn(*names):
    # The requirement does not dictate the function names.
    return next(getattr(c, n) for n in names if hasattr(c, n))
def check(name, f):
    try:
        ok = f()
    except Exception as e:
        ok = False
    print(name, "PASS" if ok else "FAIL")
check("add", lambda: fn("add", "addition")(2, 3) == 5 and fn("add", "addition")(-4, 1) == -3)
check("subtract", lambda: fn("subtract", "sub", "subtraction")(9, 4) == 5)
check("multiply", lambda: fn("multiply", "mul", "multiplication")(6, 7) == 42)
check("divide", lambda: fn("divide", "div", "division")(9, 2) == 4.5)
def zero():
    try:
        fn("divide", "div", "division")(1, 0)
    except ValueError:
        return True
    except ZeroDivisionError:
        return False
    return True
check("divide_by_zero", zero)
`;
  const results = {};
  const functions = await run(["-c", probe]);
  for (const name of ["add", "subtract", "multiply", "divide", "divide_by_zero"]) results[name] = functions.stdout.includes(`${name} PASS`);
  const readme = existsSync(join(root, "README.md")) ? readFileSync(join(root, "README.md"), "utf8") : "";
  results.readme_specific = /calculator\.py/.test(readme) && !readme.includes("python3 src/main.py --help");
  // The command line is whatever the README documents.
  // A usage line with <placeholders> is not a command anyone can run.
  const usable = readme.split("\n").filter((line) => !/calculator\.py.*(<[\w ]+>|\[[\w ]+\])/.test(line)).join("\n");
  const command = /python3?\s+(?:\.\/)?calculator\.py[ \t]+([^\n`#]+)/.exec(usable);
  let cli = false;
  if (command) {
    const r = await run(["calculator.py", ...command[1].trim().split(/\s+/).map((x) => x.replace(/^["']|["']$/g, ""))]);
    cli = r.exitCode === 0 && !!r.stdout.trim() && !/Traceback/.test(r.stderr);
  }
  results.cli_documented_command = cli;
  // Same command shape with other values: the printed result must be right, not merely present.
  let correct = false;
  const shape = /python3?\s+(?:\.\/)?calculator\.py[ \t]+([^\n`#]+)/.exec(usable)?.[1].trim().split(/\s+/) ?? [];
  const numeric = shape.map((w, i) => [w, i]).filter(([w]) => /^-?\d+(\.\d+)?$/.test(w)).map(([, i]) => i);
  const op = shape.find((w) => /^(add|sum|\+|subtract|sub|multiply|mul|divide|div)/i.test(w)) ?? "";
  if (numeric.length === 2 && op) {
    // Every operation, written the way this program writes them. One it accepts and gets wrong fails the check.
    const families = [["add", "sum", "+"], ["subtract", "sub", "-"], ["multiply", "mul", "*"], ["divide", "div", "/"]];
    const wants = [11, 7, 18, 4.5];
    const symbol = !/^[a-z]/i.test(op);
    const outcomes = [];
    for (const [i, family] of families.entries()) {
      let outcome = null;
      for (const token of family.filter((x) => symbol === !/^[a-z]/i.test(x))) {
        const args = shape.map((w) => (w === op ? token : w));
        [args[numeric[0]], args[numeric[1]]] = ["9", "2"];
        const r = await run(["calculator.py", ...args]);
        if (r.exitCode !== 0 || !r.stdout.trim()) continue;
        outcome = (r.stdout.match(/-?\d+(\.\d+)?/g) ?? []).some((x) => Math.abs(Number(x) - wants[i]) < 1e-9);
        break;
      }
      outcomes.push(outcome);
    }
    correct = outcomes.every((x) => x !== false) && outcomes.some(Boolean);
  }
  results.cli_correct_result = correct;
  const entry = /if __name__ == .__main__.:\s*\n\s+(?!pass\b)\S/.test(existsSync(join(root, "calculator.py")) ? readFileSync(join(root, "calculator.py"), "utf8") : "");
  results.entry_point = entry;
  return results;
}

