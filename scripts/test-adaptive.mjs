// Milestone 0.4: thermal protection, environment preflight, root-cause routing, no-progress detection, shared contract
// and incremental validation. The model is a deterministic FAKE; the sandbox and the servers are real.
// Run: node scripts/test-adaptive.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/autonomous/engine.ts";
import { environmentProblem, runPreflight } from "../src/autonomous/preflight.ts";
import { LinuxSandbox } from "../src/autonomous/sandbox.ts";
import { Store } from "../src/autonomous/store.ts";
import { findCpuSensor, ThermalGovernor, ThermalMonitor } from "../src/autonomous/thermal.ts";

const sandbox = new LinuxSandbox();
if (!(await sandbox.probe()).ok) {
  console.log("SKIP adaptive tests: they need the Linux sandbox");
  process.exit(0);
}
const tmp = mkdtempSync(join(tmpdir(), "mateide-adp-"));
let n = 0;
const test = async (name, fn) => {
  await fn();
  n++;
  console.log(`ok  ${name}`);
};

const PROMPT = `Create a small local web application with Python, HTML and JavaScript over HTTP.

FEATURE 1 — ITEMS
Create items with a name and a positive amount. List them.`;

const server = ({ check = 'not item.get("name") or item.get("amount", 0) <= 0', prefix = "/api/items", top = "", body = "" } = {}) => `import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
${top}
ITEMS = []
STATIC = Path(__file__).parent / "static"


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, body, kind="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/":
            self.reply(200, (STATIC / "index.html").read_bytes(), "text/html")
        elif self.path == "/app.js":
            self.reply(200, (STATIC / "app.js").read_bytes(), "text/javascript")
        elif self.path == "${prefix}":
${body}            self.reply(200, json.dumps(ITEMS).encode())
        else:
            self.reply(404, b'{"error": "no"}')

    def do_POST(self):
        item = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if ${check}:
            self.reply(400, b'{"error": "invalid"}')
            return
        ITEMS.append(item)
        self.reply(201, json.dumps(item).encode())


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 8080), Handler).serve_forever()
`;
const PAGE = '<!doctype html><html><head><title>t</title></head><body><ul id="list"></ul><script src="app.js"></script></body></html>\n';
const SCRIPT = 'document.getElementById("list").textContent = "";\nfetch("/api/items");\n';
const README = "# Items\n\nRun `python3 app.py` and open http://127.0.0.1:8080\n";
const architecture = {
  files: [{ path: "app.py", owner: "backend", purpose: "server" }, { path: "static/index.html", owner: "frontend", purpose: "page" }, { path: "static/app.js", owner: "frontend", purpose: "script" }, { path: "README.md", owner: "documentation", purpose: "docs" }],
  tables: ["items(name, amount)"],
  api: [{ method: "GET", path: "/api/items", request: "", response: "list" }, { method: "POST", path: "/api/items", request: "{name, amount}", response: "item" }],
};
const apiTest = { steps: [{ method: "POST", path: "/api/items", body: '{"name": "coffee", "amount": 5}', expect: "success", contains: "" }, { method: "GET", path: "/api/items", body: "", expect: "success", contains: "coffee" }, { method: "POST", path: "/api/items", body: '{"name": "x", "amount": -1}', expect: "rejected", contains: "" }] };
const fence = (c) => `\`\`\`\`\n${c}\`\`\`\``;

/** `write(path, attempt, prompt)` returns the content of a file; attempt counts from 0. */
function fake({ write = () => undefined, rootCauseFile, onChat } = {}) {
  const calls = [];
  const attempts = {};
  const good = { "app.py": server(), "static/index.html": PAGE, "static/app.js": SCRIPT, "README.md": README };
  return {
    calls,
    unloaded: [],
    async unload(model) {
      this.unloaded.push(model);
    },
    version: async () => "fake",
    listModels: async () => [],
    assertLocalModel: async () => {},
    chat: async (request) => {
      const { messages, format, params } = request;
      const who = /You are (Mate \w+)/.exec(messages[0].content)[1];
      calls.push({ who, threads: params.numThread, user: messages[1].content });
      await onChat?.(request, calls.length);
      const p = format?.properties;
      let content;
      if (p?.api) content = JSON.stringify(architecture);
      else if (p?.projectName) content = JSON.stringify({ projectName: "w", summary: "s", tasks: [{ id: "t1", title: "a", description: "serve items", dependsOn: [], acceptanceCriteria: ["c"], expectedFiles: ["app.py"] }] });
      else if (p?.steps) content = JSON.stringify(apiTest);
      else if (p?.approved) content = JSON.stringify({ approved: true, requirements: [], correctiveTasks: [] });
      else if (p?.classification) content = JSON.stringify({ classification: "IMPLEMENTATION_ERROR", confidence: 0.9, requirementId: "r", evidence: "the request asks for it", recommendedAction: "FIX_IMPLEMENTATION" });
      else if (p?.cause) content = JSON.stringify({ cause: "c", instructions: "i", check: "", ...(rootCauseFile && { rootCauseFile }) });
      else {
        const path = [...messages[1].content.matchAll(/Write the file (\S+) now/g)].at(-1)[1];
        const attempt = (attempts[path] = (attempts[path] ?? -1) + 1);
        content = fence(write(path, attempt) ?? good[path]);
      }
      return { content, doneReason: "stop", metrics: { inputTokens: 100, outputTokens: 50, promptEvalMs: 1, evalMs: 1, loadMs: null, totalMs: 1, ttftMs: 1 } };
    },
  };
}

async function run({ provider = fake(), ...deps } = {}) {
  const data = mkdtempSync(join(tmp, "data-"));
  const ws = mkdtempSync(join(tmp, "ws-"));
  const events = [];
  const engine = new Engine({
    store: new Store(join(data, "ai.sqlite")), provider, sandbox, dataDir: data, home: join(tmp, "home"), ...deps,
    onEvent: (e) => {
      events.push(e);
      if (e.type === "permission.requested") setImmediate(() => engine.decide(e.data.requestId, "allow_run"));
    },
  });
  const { ok, runId, error } = engine.start({ prompt: PROMPT, workspace: ws, model: "m" });
  assert.equal(ok, true, error);
  await engine.wait();
  const of = (type) => events.filter((e) => e.type === type).map((e) => e.data);
  const detail = engine.detail(runId);
  const why = () => `${detail.run.reason} ${detail.run.summary?.detail}\n${events.filter((e) => /failed|routed|blocked/.test(e.type)).map((e) => `${e.type} ${e.data.detail ?? e.data.rootCauseFile}`).join("\n")}`;
  return { ...detail, events, of, provider, ws, why, engine };
}
/** Never right, and never twice the same text. */
const broken = (path, attempt) => (path === "app.py" ? `${server({ check: 'not item.get("name")' })}# attempt ${attempt}\n` : undefined);

await test("1. a resource refused by the sandbox is an environment error, not the developer's", async () => {
  const preflight = await runPreflight(sandbox);
  assert.equal(preflight.ok, true, JSON.stringify(preflight.checks));
  const app = server({ top: 'import mimetypes\nmimetypes.MimeTypes().read("/etc/passwd")\n' });
  const d = await run({ provider: fake({ write: (p) => (p === "app.py" ? app : undefined) }) });
  assert.equal(d.run.status, "blocked", d.why());
  assert.equal(d.run.reason, "environment_error", d.why());
  assert.equal(d.run.summary.corrections, 0);
  assert.equal(d.of("run.blocked")[0].classification, "ENVIRONMENT_ERROR");
  // The same refusal asked for by a line of the project is the project's fault.
  assert.equal(environmentProblem('  File "/tmp/copy/app.py", line 3, in <module>\n    open("/etc/passwd")\nPermissionError: [Errno 13] Permission denied: \'/etc/passwd\''), null);
  const refused = await run({ preflight: async () => ({ ok: false, checks: [{ name: "mime types", ok: false, detail: "PermissionError" }] }) });
  assert.equal(refused.run.reason, "environment_error");
  assert.equal(refused.provider.calls.length, 0, "nothing is generated on a broken environment");
});

const scriptNeedsForm = 'document.getElementById("list").textContent = "";\ndocument.getElementById("form");\ndocument.getElementById("total");\nfetch("/api/items");\n';
const fullPage = PAGE.replace('<ul id="list"></ul>', '<form id="form"></form><b id="total"></b><ul id="list"></ul>');

await test("2. a script that looks for missing elements sends the fix to the page", async () => {
  const d = await run({ provider: fake({ write: (p, i) => (p === "static/app.js" ? scriptNeedsForm : p === "static/index.html" && i ? fullPage : undefined) }) });
  const route = d.of("diagnosis.routed")[0];
  assert.equal(route.detectedIn, "static/app.js", d.why());
  assert.equal(route.rootCauseFile, "static/index.html");
  assert.equal(route.classification, "MISSING_DOM_ELEMENTS");
  assert.equal(route.assignedAgent, "mate-frontend");
  assert.ok(d.tasks.some((t) => t.key.startsWith("fix-") && t.expectedFiles.includes("static/index.html")));
  assert.equal(d.run.status, "completed", d.why());
  const versions = d.of("contract.shared").map((e) => e.detail);
  assert.deepEqual(versions, ["version 1", "version 2"], "the new ids are a new version of the contract");
});

await test("3. the same error without improvement changes strategy and then stops", async () => {
  const d = await run({ provider: fake({ write: broken }) });
  assert.equal(d.run.status, "blocked", d.why());
  assert.equal(d.run.reason, "blocked_no_progress");
  assert.equal(d.run.summary.corrections, 5, "the sixth appearance ends the run");
  assert.deepEqual(d.of("agent.selected").map((e) => e.strategy), ["targeted correction", "rewrite of the affected function", "rewrite of the module", "decomposed requirement", "new plan"]);
  assert.ok(d.provider.calls.some((c) => c.who === "Mate Debugger"));
});

await test("4. frontend and backend with different routes are refused with evidence", async () => {
  const d = await run({ provider: fake({ write: (p) => (p === "app.py" ? server({ prefix: "/items" }) : p === "static/app.js" ? 'fetch("/things");\n' : undefined) }) });
  assert.equal(d.run.status, "blocked", d.why());
  assert.match(d.of("phase.failed")[0].detail, /backend: app\.py: GET \/api\/items: the route does not exist/);
  const script = await run({ provider: fake({ write: (p) => (p === "static/app.js" ? 'fetch("/things", { method: "PUT" });\n' : undefined) }) });
  assert.match(script.of("phase.failed")[0].detail, /PUT \/things, which the contract does not define/, script.why());
  assert.notEqual(script.run.status, "completed");
});

await test("5. a module used without importing it is caught before the server starts", async () => {
  const app = server({ body: "            database.items()\n" });
  const d = await run({ provider: fake({ write: (p, i) => (p === "app.py" && !i ? app : undefined) }) });
  assert.equal(d.run.status, "completed", d.why());
  const first = d.events.findIndex((e) => e.type === "phase.failed");
  assert.match(d.events[first].data.detail, /without importing it\. Add: import database/);
  assert.equal(d.events.slice(0, first).some((e) => e.type === "permission.requested" && e.data.capability === "process.python"), false, "nothing was run yet");
});

await test("6. changing files without improving anything does not reset the counter", async () => {
  const d = await run({ provider: fake({ write: broken }), limits: { maxStalledCorrections: 3 } });
  assert.equal(d.run.reason, "blocked_no_progress", d.why());
  assert.deepEqual(d.of("progress.fingerprint").map((e) => e.stalled), [1, 2, 3]);
  const timed = await run({ provider: fake({ write: broken }), limits: { maxNoProgressMs: 0 } });
  assert.equal(timed.run.reason, "blocked_no_progress", timed.why());
  assert.equal(timed.run.summary.corrections, 3, "the time limit needs three failed corrections");
});

await test("7. the debugger's file is evaluated and put in the corrective task", async () => {
  const d = await run({ provider: fake({ write: broken, rootCauseFile: "static/app.js" }) });
  const routes = d.of("diagnosis.routed");
  assert.equal(routes[0].rootCauseFile, "app.py");
  assert.equal(routes[1].rootCauseFile, "static/app.js", d.why());
  assert.ok(d.tasks.some((t) => t.expectedFiles.includes("static/app.js") && t.key.startsWith("fix-")));
  assert.ok(routes[2].targets.length > 1, "from the third time on, the related files go together");
  const invented = await run({ provider: fake({ write: broken, rootCauseFile: "../../etc/hosts" }) });
  assert.ok(invented.of("diagnosis.routed").every((r) => r.rootCauseFile === "app.py"), "a file that is not of the project is ignored");
});

await test("8. high temperatures reduce the load, pause and stop", async () => {
  const g = new ThermalGovernor();
  assert.deepEqual([70, 78, 83, 87, 84, 81, 76, 72].map((t) => g.update(t)), ["normal", "warn", "throttle", "pause", "pause", "throttle", "warn", "normal"]);
  assert.deepEqual([90, 40].map((t) => g.update(t)), ["stop", "stop"], "a critical stop is not lifted by cooling down");
  assert.equal(new ThermalGovernor().update(null), "stop");
  assert.equal(new ThermalGovernor().update(89.9), "pause");
  assert.equal(new ThermalGovernor().update(90), "stop");

  const hwmon = mkdtempSync(join(tmp, "hwmon-"));
  for (const [dir, name, label, value] of [["hwmon0", "nvme", "Composite", "95000"], ["hwmon1", "k10temp", "Tctl", "61500"]]) {
    mkdirSync(join(hwmon, dir));
    writeFileSync(join(hwmon, dir, "name"), `${name}\n`);
    writeFileSync(join(hwmon, dir, "temp1_label"), `${label}\n`);
    writeFileSync(join(hwmon, dir, "temp1_input"), `${value}\n`);
  }
  assert.equal(findCpuSensor(hwmon, hwmon).read(), 61.5, "the CPU, not the disk");

  let temperature = 85;
  const monitor = () => new ThermalMonitor({ label: "fake", read: () => temperature }, { pollMs: 5, recordMs: 0, maxCooldownMs: 2000 });
  const slow = await run({ provider: fake(), thermal: monitor() });
  assert.equal(slow.run.status, "completed", slow.why());
  assert.ok(slow.provider.calls.every((c) => c.threads === 2), "half of the four threads");

  temperature = 50;
  const paused = await run({
    thermal: monitor(),
    provider: fake({
      onChat: (request, count) => count === 2 && new Promise((_, reject) => {
        temperature = 88;
        setTimeout(() => (temperature = 50), 60);
        request.signal.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    }),
  });
  assert.equal(paused.run.status, "completed", paused.why());
  assert.equal(paused.of("thermal.paused").length, 1);
  assert.equal(paused.of("thermal.resumed").length, 1);
  assert.deepEqual(paused.provider.unloaded, ["m"], "cancelling is not enough: the model is unloaded");
  assert.ok(paused.of("thermal.sample").length > 0);

  const thermal = monitor();
  const stopped = await run({
    thermal,
    provider: fake({
      onChat: (request) => new Promise((_, reject) => {
        temperature = 90;
        request.signal.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    }),
  });
  assert.equal(stopped.run.reason, "thermal_critical", stopped.why());
  assert.equal(stopped.run.status, "blocked");
  assert.equal(stopped.provider.calls.length, 1);
  // Hot enough to pause, and it keeps rising while paused.
  temperature = 50;
  const rising = await run({
    thermal: monitor(),
    provider: fake({
      onChat: (request) => new Promise((_, reject) => {
        temperature = 88;
        setTimeout(() => (temperature = 90), 40);
        request.signal.addEventListener("abort", () => reject(new Error("aborted")));
      }),
    }),
  });
  assert.equal(rising.run.reason, "thermal_critical", rising.why());
  assert.equal(rising.run.status, "blocked");
  temperature = 40;
  const again = await run({ thermal });
  assert.equal(again.run.reason, "thermal_critical");
  assert.equal(again.provider.calls.length, 0, "it does not start again by itself");
});

/** Heats the CPU while a command runs: the command only ends because the guard aborts it. */
function slowSandbox(heat) {
  const slow = Object.create(sandbox);
  slow.python = async (options) => {
    if (!options.signal?.aborted) {
      heat();
      await new Promise((done) => options.signal.addEventListener("abort", done, { once: true }));
    }
    return sandbox.python(options);
  };
  return slow;
}

await test("9. reaching 90 °C cuts the run even while no model is answering", async () => {
  let temperature = 50;
  const cut = await run({
    thermal: new ThermalMonitor({ label: "fake", read: () => temperature }, { pollMs: 5, recordMs: 0 }),
    provider: fake(),
    sandbox: slowSandbox(() => (temperature = 90)),
  });
  assert.equal(cut.run.reason, "thermal_critical", cut.why());
  assert.equal(cut.run.status, "blocked");
  assert.deepEqual(cut.provider.unloaded, ["m"]);
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${n} tests passed`);
process.exit(0);
