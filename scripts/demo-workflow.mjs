// npm run demo:workflow — the autonomous loop end to end, with simulated agents on a temporary database and workspace.
// The controller, the executor, the sandbox, the tests and the gates are the real ones. No model is called.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { capabilities, harness, put } from "./lib/scripted-team.mjs";

if (!capabilities.levels.UNIT) throw new Error("The demo runs real tests in the sandbox, which is not available here.");

const CACHE = {
  redis: 'class Cache:\n    """Would talk to Redis."""\n\n    def __init__(self):\n        self.client = None\n\n    def get(self, key):\n        return self.client.get(key)\n\n    def put(self, key, value):\n        self.client.set(key, value)\n',
  memory: 'class Cache:\n    """In memory. A Redis version can replace it behind get/put."""\n\n    def __init__(self):\n        self.data = {}\n\n    def get(self, key):\n        return self.data.get(key)\n\n    def put(self, key, value):\n        self.data[key] = value\n',
};
const EXPENSES_BAD = "from cache import Cache\n\ncache = Cache()\n\n\ndef total(items):\n    return max(items, default=0)\n";
const EXPENSES_GOOD = "from cache import Cache\n\ncache = Cache()\n\n\ndef total(items):\n    return sum(items)\n";
const FORMAT = "def money(value):\n    return f'$ {value:.2f}'\n";
const TESTS = {
  1: "import unittest\nfrom cache import Cache\n\n\nclass T(unittest.TestCase):\n    def test_keeps_what_is_put(self):\n        c = Cache()\n        if hasattr(c, 'client'):\n            c.client = type('Stub', (), {'d': {}, 'get': lambda s, k: s.d.get(k), 'set': lambda s, k, v: s.d.__setitem__(k, v)})()\n        c.put('a', 1)\n        self.assertEqual(c.get('a'), 1)\n",
  2: "import unittest\nfrom expenses import total\n\n\nclass T(unittest.TestCase):\n    def test_total(self):\n        self.assertEqual(total([2, 3]), 5)\n",
  3: "import unittest\nfrom formatting import money\n\n\nclass T(unittest.TestCase):\n    def test_money(self):\n        self.assertEqual(money(5), '$ 5.00')\n",
};
const FILES = { 1: "cache.py", 2: "expenses.py", 3: "formatting.py" };
const project = () => ({
  ids: [1, 2, 3],
  file: (k) => FILES[k],
  test: (k) => TESTS[k],
  requirement: "Register expenses and show their total formatted as money. Cache the last total. No sockets.",
  plan: {
    criteria: [{ id: "c1", text: "the cache returns what was put", verification: "test", mandatory: true }, { id: "c2", text: "total([2, 3]) returns 5", verification: "test", mandatory: true }, { id: "c3", text: "money(5) returns '$ 5.00'", verification: "test", mandatory: true }],
    tasks: [
      { id: "t1", title: "Cache", dependsOn: [], criteria: ["c1"], files: ["cache.py"], agent: "mate-database", priority: 2 },
      { id: "t2", title: "Expense total", dependsOn: ["t1"], criteria: ["c2"], files: ["expenses.py"], agent: "mate-backend", priority: 1 },
      { id: "t3", title: "Money format", dependsOn: [], criteria: ["c3"], files: ["formatting.py"] },
    ],
    suites: [1, 2, 3].map((k) => ({ id: `s${k}`, module: `guard_${k}`, level: "UNIT", runner: "unittest", mandatory: true, criteria: [`c${k}`], protected: true, ...(k === 1 && { smoke: true }) })),
  },
});

const work = (cwd, path, content, more = {}) => (put(cwd, path, content), { summary: "done", filesChanged: [path], claims: [], blockers: [], ...more });
const roles = ({ defect }) => ({
  analyst: () => ({ statements: [{ id: "c2", text: "show the total of the expenses", kind: "EXPLICIT", quote: "show their total", mandatory: true }, { id: "i1", text: "amounts are positive", kind: "ASSUMPTION", quote: "", mandatory: false }], questions: [] }),
  developer: (c) => {
    if (c.task === "t1") {
      const memory = /Replace Redis/.test(c.prompt);
      return work(c.cwd, "cache.py", memory ? CACHE.memory : CACHE.redis, memory ? {} : { decisions: [{ category: "TECHNOLOGY", title: "Cache", decision: "Use Redis", rationale: "Common choice for caching.", affectedTasks: ["t1"] }] });
    }
    if (c.task === "t2") return work(c.cwd, "expenses.py", defect && c.n === 0 ? EXPENSES_BAD : EXPENSES_GOOD);
    return work(c.cwd, "formatting.py", FORMAT);
  },
  diagnostician: () => ({ cause: "total() returns the largest amount", instructions: "add every amount", check: "total([2, 3]) is 5" }),
});

const h1 = harness(project(), { roles: roles({ defect: true }) });
const h2 = harness(project(), { roles: roles({ defect: false }) });
const line = (title) => console.log(`\n== ${title} ${"=".repeat(Math.max(0, 70 - title.length))}`);
const print = (h, id, from = 0) => {
  const all = h.loop.timeline(id);
  for (const l of all.slice(from)) console.log(`  ${l.text.replaceAll(h.root, "<tmp>")}`);
  return all.length;
};
const summary = (h, s) => {
  console.log(`\n  result: ${s.state}${s.reason ? ` (${s.reason})` : ""}; done ${s.tasks.done.join(", ")}; simulated invocations ${h.calls.length}`);
};

line("1. Requirement, plan, specialists, defect, correction, review, delivery");
const first = h1.start({ workspaceId: "demo", config: { sdd: "full" } });
console.log(`  requirement: ${project().requirement}`);
let s = await h1.loop.run(first);
print(h1, first);
summary(h1, s);
if (s.state !== "COMPLETED") process.exit(1);

line("2. A person steps in: pause while task 3 runs, replace Redis, continue");
const second = h2.start({ workspaceId: "demo", config: { sdd: "light" } });
await h2.loop.run(second, { onStep: (a) => a.taskId === "t3" && h2.loop.pauseRun(second) });
let shown = print(h2, second);
const cache = h2.loop.decisions.list(second).find((d) => d.title === "Cache");
const impact = h2.loop.intervene(second, {
  createdBy: "person", rejectDecisionId: cache.id,
  instructions: "Replace Redis with an in-memory cache. Keep an interface so Redis can be added later. Continue with the rest.",
  newDecision: { category: "TECHNOLOGY", title: "Cache", decision: "In-memory cache behind get/put", rationale: "asked by the person" },
});
console.log(`\n  impact: redo ${impact.affectedTasks.join(", ")}; keep ${impact.preservedTasks.join(", ")}`);
shown = print(h2, second, shown);
s = await h2.loop.resumeRun(second);
print(h2, second, shown);
summary(h2, s);
console.log(`  decisions: ${h2.loop.decisions.list(second).map((d) => `${d.decision} [${d.status}]`).join(" | ")}`);
console.log(`  cache.py now: ${readFileSync(join(h2.ws, "cache.py"), "utf8").split("\n")[1].trim()}`);
const ok = s.state === "COMPLETED";
for (const h of [h1, h2]) rmSync(h.root, { recursive: true, force: true });
console.log(ok ? "\nDemo finished. Everything above ran with simulated agents; no real provider was verified." : "\nDemo FAILED");
process.exit(ok ? 0 : 1);
