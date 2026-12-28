// Web mode of the autonomous engine with a FAKE model (test fixture): virtual network, static gates, API checks and
// correction. The application below only exists to test the engine.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/autonomous/engine.ts";
import { LinuxSandbox } from "../src/autonomous/sandbox.ts";
import { Store } from "../src/autonomous/store.ts";
import { buildContract } from "../src/autonomous/contract.ts";
import { parseApiTest, staticFindings } from "../src/autonomous/web.ts";
import { startWebApp } from "../src/autonomous/webhost.ts";

const sandbox = new LinuxSandbox();
if (!(await sandbox.probe()).ok) {
  console.log("SKIP web tests: they need the Linux sandbox");
  process.exit(0);
}
const tmp = mkdtempSync(join(tmpdir(), "mateide-web-"));
let n = 0;
const test = async (name, fn) => {
  await fn();
  n++;
  console.log(`ok  ${name}`);
};

const PROMPT = `Create a small local web application with Python, HTML and JavaScript over HTTP.

TECHNICAL REQUIREMENTS
Use the standard library.

FEATURE 1 — ITEMS
Create items with a name and a positive amount. List them.

USER EXPERIENCE
Use a dark background.

FEATURE 2 — DOCUMENTATION
Include a README.md explaining how to start it.`;

const server = (validate) => `import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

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
        else:
            self.reply(200, json.dumps(ITEMS).encode())

    def do_POST(self):
        item = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if ${validate}:
            self.reply(400, b'{"error": "invalid"}')
            return
        ITEMS.append(item)
        self.reply(201, json.dumps(item).encode())


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", 8080), Handler).serve_forever()
`;
const good = server('not item.get("name") or item.get("amount", 0) <= 0');
const files = {
  "static/index.html": '<!doctype html><html><head><title>t</title></head><body><ul id="list"></ul><script src="app.js"></script></body></html>\n',
  "static/app.js": 'document.getElementById("list").textContent = "";\n',
  "README.md": "# Items\n\nRun `python3 app.py` and open http://127.0.0.1:8080\n",
};
const architecture = {
  files: [{ path: "app.py", owner: "backend", purpose: "server" }, { path: "static/index.html", owner: "frontend", purpose: "page" }, { path: "static/app.js", owner: "frontend", purpose: "script" }, { path: "README.md", owner: "documentation", purpose: "docs" }],
  tables: ["items(name, amount)"],
  api: [{ method: "GET", path: "/api/items", request: "", response: "list" }, { method: "POST", path: "/api/items", request: "{name, amount}", response: "item" }],
};
const apiTest = { steps: [{ method: "POST", path: "/api/items", body: '{"name": "coffee", "amount": 5}', expect: "success", contains: "" }, { method: "GET", path: "/api/items", body: "", expect: "success", contains: "coffee" }, { method: "POST", path: "/api/items", body: '{"name": "x", "amount": -1}', expect: "rejected", contains: "" }] };
const fence = (c) => `\`\`\`\`\n${c}\`\`\`\``;

function fake(firstServer) {
  const asked = [];
  let apps = 0;
  return {
    asked,
    version: async () => "fake",
    listModels: async () => [],
    assertLocalModel: async () => {},
    chat: async ({ messages, format }) => {
      const system = messages[0].content;
      const user = messages[1].content;
      asked.push(/You are (Mate \w+)/.exec(system)[1]);
      const p = format?.properties;
      let content;
      if (p?.api) content = JSON.stringify(architecture);
      else if (p?.projectName) content = JSON.stringify({ projectName: "w", summary: "s", tasks: [{ id: "t1", title: "a", description: "serve items", dependsOn: [], acceptanceCriteria: ["c"], expectedFiles: ["app.py"] }] });
      else if (p?.steps) content = JSON.stringify(apiTest);
      else if (p?.approved) content = JSON.stringify({ approved: true, requirements: [], correctiveTasks: [] });
      else if (p?.classification) content = JSON.stringify({ classification: "IMPLEMENTATION_ERROR", confidence: 0.9, requirementId: "r", evidence: "the request asks for it", recommendedAction: "FIX_IMPLEMENTATION" });
      else if (p?.cause) content = JSON.stringify({ cause: "c", instructions: "i", check: "" });
      else {
        const path = /Write the file (\S+) now/.exec(user)[1];
        content = fence(path === "app.py" ? (apps++ ? good : firstServer) : files[path]);
      }
      return { content, doneReason: "stop", metrics: { inputTokens: 100, outputTokens: 50, promptEvalMs: 1, evalMs: 1, loadMs: null, totalMs: 1, ttftMs: 1 } };
    },
  };
}

async function run(provider) {
  const data = mkdtempSync(join(tmp, "data-"));
  const ws = mkdtempSync(join(tmp, "ws-"));
  const events = [];
  const engine = new Engine({
    store: new Store(join(data, "ai.sqlite")), provider, sandbox, dataDir: data, home: join(tmp, "home"),
    onEvent: (e) => {
      events.push(e);
      if (e.type === "permission.requested") setImmediate(() => engine.decide(e.data.requestId, "allow_run"));
    },
  });
  const { ok, runId, error } = engine.start({ prompt: PROMPT, workspace: ws, model: "m" });
  assert.equal(ok, true, error);
  await engine.wait();
  return { ...engine.detail(runId), ws, events };
}
const failures = (d) => d.events.filter((e) => e.type === "qa.failed").map((e) => e.data.detail);

await test("a specification with headings keeps every line under a requirement", () => {
  const c = buildContract(PROMPT);
  assert.deepEqual(c.requirements.map((r) => r.description), ["APPLICATION", "TECHNICAL REQUIREMENTS", "FEATURE 1 — ITEMS", "USER EXPERIENCE", "FEATURE 2 — DOCUMENTATION"]);
});

await test("the served application gets no network and answers through the virtual loopback", async () => {
  const dir = mkdtempSync(join(tmp, "app-"));
  writeFileSync(join(dir, "app.py"), `import socket, _socket\ntry:\n    _socket.socket()\n    print("OPEN")\nexcept PermissionError:\n    print("closed")\n${good}`);
  mkdirSync(join(dir, "static"));
  writeFileSync(join(dir, "static", "index.html"), files["static/index.html"]);
  const app = await startWebApp(dir, join(dir, "app.py"), { timeoutMs: 20_000 });
  assert.deepEqual([app.host, app.port], ["127.0.0.1", 8080]);
  assert.equal((await app.request("GET", "/")).status, 200);
  app.close();
  writeFileSync(join(dir, "app.py"), "raise RuntimeError('boom')\n");
  await assert.rejects(startWebApp(dir, join(dir, "app.py"), { timeoutMs: 20_000 }), /boom/);
});

await test("static checks and API cases refuse what cannot be verified", () => {
  const found = staticFindings(tmp, { "index.html": '<script src="https://cdn.example/x.js"></script>', "app.py": "" }).map((f) => f.code);
  assert.deepEqual(found, ["external_resource"]);
  const invented = parseApiTest(JSON.stringify({ steps: [{ method: "GET", path: "/api/items", body: "", expect: "success", contains: "never sent" }] }), architecture);
  assert.equal(invented.value.steps[0].contains, "");
  assert.equal(parseApiTest(JSON.stringify({ steps: [{ method: "GET", path: "/nope", body: "", expect: "success", contains: "" }] }), architecture).ok, false);
});

await test("a page without the elements its script uses is the file to fix; a stray name is the script's fault", () => {
  const page = '<main></main><script src="/static/app.js"></script>';
  const script = 'document.getElementById("form"); document.querySelector("#list"); document.getElementById("total");';
  const of = (html) => staticFindings(tmp, { "static/index.html": html, "static/app.js": script }).filter((f) => f.code === "missing_elements").map((f) => f.file);
  mkdirSync(join(tmp, "static"), { recursive: true });
  writeFileSync(join(tmp, "static", "app.js"), script);
  assert.deepEqual(of(page), ["static/index.html"]);
  assert.deepEqual(of(`<form id="form"></form><ul id="list"></ul>${page}`), ["static/app.js"]);
});

await test("the standard static file server works inside the sandbox", async () => {
  const dir = mkdtempSync(join(tmp, "app-"));
  writeFileSync(join(dir, "app.py"), "from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer\nThreadingHTTPServer((\"127.0.0.1\", 8080), SimpleHTTPRequestHandler).serve_forever()\n");
  writeFileSync(join(dir, "page.html"), "<!doctype html><html></html>\n");
  const app = await startWebApp(dir, join(dir, "app.py"), { timeoutMs: 20_000 });
  const answer = await app.request("GET", "/page.html");
  app.close();
  assert.equal(answer.status, 200, app.log());
});

await test("architect, planner, specialists, QA and reviewer build a web application and fix its defect", async () => {
  const provider = fake(server('not item.get("name")'));
  const d = await run(provider);
  assert.match(failures(d)[0], /gate 5 app\.py/, failures(d).join("\n"));
  assert.equal(d.run.status, "completed", `${d.run.summary?.detail}\n${failures(d).join("\n")}`);
  for (const agent of ["Mate Architect", "Mate Planner", "Mate Backend", "Mate Frontend", "Mate Documentation", "Mate QA", "Mate Reviewer"]) assert.ok(provider.asked.includes(agent), agent);
  assert.equal(d.run.summary.corrections, 1);
});

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${n} tests passed`);
process.exit(0);
