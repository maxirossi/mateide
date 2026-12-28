// The five benchmark projects and their acceptance checks, fixed before any generation. Black box: each prompt states
// the command line, and the checks only run those commands, inside the sandbox, on a throwaway copy of the project.
// Project knowledge lives here, never in the engine.
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { independentChecks, PROMPT as CALCULATOR } from "./calculator.mjs";

/** Runs commands one after another in a writable copy, so persisted data carries over and the project is untouched. */
async function session(sandbox, root, checks) {
  const copy = mkdtempSync(join(tmpdir(), "mate-accept-"));
  try {
    cpSync(root, copy, { recursive: true });
    const run = async (...args) => {
      const r = await sandbox.python({ cwd: copy, readOnly: [copy], writable: [copy], args, timeoutMs: 20_000 });
      const crashed = /Traceback \(most recent call last\)/.test(r.stderr);
      return { ...r, out: r.stdout.trim(), ok: r.exitCode === 0 && !r.timedOut && !crashed, crashed, rejected: !crashed && !r.timedOut && (r.exitCode !== 0 || /error|invalid|inv[aá]lid|unknown|could not|cannot|must be|not (a |an )?(number|valid|supported|recogni[sz]ed)/i.test(r.stdout + r.stderr)) };
    };
    return await checks(run);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

const numbers = (text) => (text.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);
const has = (r, value) => r.ok && numbers(r.out).some((x) => Math.abs(x - value) < 0.01);
const readme = (root, file) => existsSync(join(root, "README.md")) && readFileSync(join(root, "README.md"), "utf8").includes(file);

export const PROJECTS = {
  calculator: {
    prompt: CALCULATOR,
    checks: (sandbox, root) => independentChecks(sandbox, root),
  },
  temperature: {
    prompt: `Create a Python command-line temperature converter using only the Python standard library.

Convert between Celsius, Fahrenheit and Kelvin.

Create a converter.py file. It is run as: \`python3 converter.py 100 c f\`
The arguments are the value, the source unit and the target unit, where a unit is c, f or k. Print the converted number.

Handle invalid values and unknown units gracefully.

Include a README explaining how to run it.`,
    checks: (sandbox, root) =>
      session(sandbox, root, async (run) => {
        const convert = (value, from, to) => run("converter.py", String(value), from, to);
        const bad = await convert("abc", "c", "f");
        const unit = await convert(10, "c", "z");
        return {
          celsius_to_fahrenheit: has(await convert(100, "c", "f"), 212),
          fahrenheit_to_celsius: has(await convert(32, "f", "c"), 0),
          celsius_to_kelvin: has(await convert(0, "c", "k"), 273.15),
          kelvin_to_celsius: has(await convert(273.15, "k", "c"), 0),
          fahrenheit_to_kelvin: has(await convert(212, "f", "k"), 373.15),
          inverse_round_trip: has(await convert(98.6, "f", "c"), 37),
          invalid_value_rejected: bad.rejected,
          unknown_unit_rejected: unit.rejected,
          readme_specific: readme(root, "converter.py"),
        };
      }),
  },
  password: {
    prompt: `Create a local command-line password generator in Python using only the standard library.

Use the secrets module to choose the characters.

Create a passgen.py file. It is run as: \`python3 passgen.py --length 16\`
It prints only the password. The options --no-upper, --no-lower, --no-digits and --no-symbols each remove one category of characters.

Every enabled category must appear at least once.

Reject a length that is too short or not a number gracefully.

Include a README explaining how to run it.`,
    checks: (sandbox, root) =>
      session(sandbox, root, async (run) => {
        const gen = (...args) => run("passgen.py", ...args);
        const many = [];
        for (let i = 0; i < 8; i++) many.push(await gen("--length", "12"));
        const all = many.every((r) => r.ok && r.out.length === 12 && /[a-z]/.test(r.out) && /[A-Z]/.test(r.out) && /\d/.test(r.out) && /[^A-Za-z0-9]/.test(r.out));
        const digits = await gen("--length", "20", "--no-upper", "--no-lower", "--no-symbols");
        const letters = await gen("--length", "20", "--no-digits", "--no-symbols");
        const zero = await gen("--length", "0");
        const word = await gen("--length", "abc");
        return {
          length_and_categories: all,
          passwords_differ: new Set(many.map((r) => r.out)).size === many.length,
          digits_only: digits.ok && /^\d{20}$/.test(digits.out),
          letters_only: letters.ok && /^[A-Za-z]{20}$/.test(letters.out),
          zero_length_rejected: zero.rejected,
          non_number_rejected: word.rejected,
          uses_secrets: existsSync(join(root, "passgen.py")) && /^\s*(import .*\bsecrets\b|from secrets import)/m.test(readFileSync(join(root, "passgen.py"), "utf8")),
          readme_specific: readme(root, "passgen.py"),
        };
      }),
  },
  todo: {
    prompt: `Create a command-line todo list in Python using only the standard library.

Create a todo.py file. Tasks are stored in a local JSON file named todo.json in the current folder.

The command \`python3 todo.py add "buy milk"\` creates a task. Tasks are numbered starting at 1.
The command \`python3 todo.py list\` shows one task per line with its number, [ ] or [x], and its text.
The command \`python3 todo.py done 1\` completes a task.
The command \`python3 todo.py remove 1\` deletes a task.

Include a README explaining how to run it.`,
    checks: (sandbox, root) =>
      session(sandbox, root, async (run) => {
        const todo = (...args) => run("todo.py", ...args);
        const added = [await todo("add", "buy milk"), await todo("add", "walk dog")];
        const listed = await todo("list");
        const done = await todo("done", "1");
        const after = await todo("list");
        const removed = await todo("remove", "1");
        const final = await todo("list");
        const missing = await todo("done", "99");
        const line = (r, text) => r.out.split("\n").find((l) => l.includes(text)) ?? "";
        return {
          create: added.every((r) => r.ok),
          list_shows_tasks: listed.ok && line(listed, "buy milk").includes("[ ]") && line(listed, "walk dog").includes("[ ]"),
          complete: done.ok && line(after, "buy milk").includes("[x]") && line(after, "walk dog").includes("[ ]"),
          delete: removed.ok && final.ok && !final.out.includes("buy milk") && final.out.includes("walk dog"),
          unknown_task_no_crash: !missing.crashed,
          readme_specific: readme(root, "todo.py"),
        };
      }),
  },
  inventory: {
    prompt: `Create a command-line inventory manager in Python using only the standard library.

Create an inventory.py file. Products are stored in a local JSON file named inventory.json in the current folder.

The command \`python3 inventory.py add apple 10 0.5\` creates a product with a name, a quantity and a unit price.
The command \`python3 inventory.py set apple 7\` changes the quantity of a product.
The command \`python3 inventory.py list\` shows every product with its quantity and price.
The command \`python3 inventory.py search app\` shows the products whose name contains the text.
The command \`python3 inventory.py total\` prints the total value of the inventory.

Include a README explaining how to run it.`,
    checks: (sandbox, root) =>
      session(sandbox, root, async (run) => {
        const inv = (...args) => run("inventory.py", ...args);
        const added = [await inv("add", "apple", "10", "0.5"), await inv("add", "banana", "4", "2")];
        const first = await inv("total");
        const changed = await inv("set", "apple", "20");
        const listed = await inv("list");
        const found = await inv("search", "ban");
        const second = await inv("total");
        const missing = await inv("set", "pear", "1");
        return {
          create: added.every((r) => r.ok),
          total: has(first, 13),
          modify_quantity: changed.ok && has(second, 18),
          list: listed.ok && listed.out.includes("apple") && listed.out.includes("banana"),
          search: found.ok && found.out.includes("banana") && !found.out.includes("apple"),
          persisted: has(second, 18),
          unknown_product_no_crash: !missing.crashed,
          readme_specific: readme(root, "inventory.py"),
        };
      }),
  },
};
