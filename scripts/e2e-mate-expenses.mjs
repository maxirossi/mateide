// MateExpenses: the project is created with the wizard's services and every line of the application is written by the
// local model through the agent runtime. Nothing here edits, completes or hints at application code.
//   node scripts/e2e-mate-expenses.mjs --model qwen2.5-coder:7b [--parent <dir>] [--out <dir>]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Engine } from "../src/autonomous/engine.ts";
import { OllamaProvider } from "../src/autonomous/ollama.ts";
import { LinuxSandbox } from "../src/autonomous/sandbox.ts";
import { systemThermal } from "../src/autonomous/thermal.ts";
import { Store } from "../src/autonomous/store.ts";
import { workspaceId } from "../src/autonomous/workspace.ts";
import { createProject } from "../src/project/initializer.ts";
import { PRESETS } from "../src/project/catalog.ts";
import { exportDatabase, recordingProvider, sampler, save } from "./lib/evidence.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const root = new URL("..", import.meta.url).pathname;
const model = option("model", "qwen2.5-coder:7b");
const parent = option("parent", "/home/maxi/Escritorio/matelabs/projects");
const prompt = readFileSync(join(root, "scripts", "acceptance", "mate-expenses-prompt.txt"), "utf8").trim();
const out = join(option("out", join(root, "artifacts", "autonomous-experiment", "09-mate-expenses")), `attempt-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`);
const data = join(out, "data");
mkdirSync(data, { recursive: true });

const implementation = () => {
  const hash = createHash("sha256");
  for (const dir of ["src/autonomous", "src/project"]) for (const f of readdirSync(join(root, dir)).sort()) hash.update(readFileSync(join(root, dir, f)));
  return hash.digest("hex").slice(0, 12);
};

const thermal = systemThermal();
if (!thermal) throw new Error("No CPU temperature sensor: a long run is not started without thermal protection.");
const sandbox = new LinuxSandbox();
const isolation = await sandbox.probe();
if (!isolation.ok) throw new Error(isolation.error);
const ollama = new OllamaProvider();
await ollama.assertLocalModel(model);

let name = "mate-expenses";
for (let n = 2; existsSync(join(parent, name)); n++) name = `mate-expenses-${n}`;
const made = createProject({ name, description: "Local personal finance application", parent, template: "empty", git: true, branch: "main", agents: [...PRESETS.fullstack.extra, "mate-debugger", "mate-documentation"], model, numCtx: 12288, profile: "extended", instructions: true, conventions: true, includeAgents: true }, [], join(dirname(out), "home"));
if (!made.ok) throw new Error(made.error);
const workspace = made.destination;
const record = made.record;
const templateFiles = made.files;

const transcript = [];
const events = [];
const versions = [];
const store = new Store(join(data, "ai.sqlite"));
let interventions = 0;
const flush = () => {
  save(out, "events.json", events);
  save(out, "transcript.json", transcript);
  save(out, "file-versions.json", versions);
};
const engine = new Engine({
  store, provider: recordingProvider(ollama, transcript), sandbox, thermal, dataDir: data, projects: (path) => (path === workspace ? record : null),
  onEvent: (e) => {
    events.push(e);
    if (e.type === "tool.completed") for (const file of e.data.files ?? []) versions.push({ seq: e.seq, at: e.timestamp, agent: e.agentId, taskId: e.taskId, path: file, content: readFileSync(join(workspace, file), "utf8") });
    if (e.type === "permission.requested") {
      interventions++;
      setImmediate(() => engine.decide(e.data.requestId, "allow_run"));
    }
    if (e.type !== "tool.completed") console.log(`${e.timestamp.slice(11, 19)} ${e.type} ${e.agentId ?? ""} ${String(e.data.detail ?? e.data.title ?? e.data.error ?? "").split("\n")[0].slice(0, 150)}`);
    flush();
  },
});
const grant = (agentId, capability) => engine.permissions.decide({ workspaceId: workspaceId(workspace), agentId, capability, resourceScope: workspace, runId: "" }, "allow_workspace");
const writers = ["mate-developer", "mate-backend", "mate-frontend", "mate-database", "mate-documentation"];
for (const agent of [...writers, "mate-planner", "mate-architect", "mate-qa", "mate-reviewer", "mate-debugger"]) grant(agent, "filesystem.read");
for (const agent of writers) {
  grant(agent, "filesystem.write");
  grant(agent, "filesystem.create_directory");
}
grant("mate-qa", "process.python");
grant("mate-qa", "process.tests");

const info = (await ollama.listModels()).find((m) => m.name === model);
const version = implementation();
const started = Date.now();
const load = sampler();
const res = engine.start({ prompt, workspace, model });
if (!res.ok) throw new Error(res.error);
await engine.wait();
const detail = engine.detail(res.runId);
const resources = load.stop();
flush();
save(out, "database.json", exportDatabase(store.db));
save(out, "detail.json", { run: detail.run, tasks: detail.tasks, contract: store.contract(res.runId), usage: detail.usage });

const acceptanceDir = join(out, "acceptance");
try {
  execFileSync(process.execPath, ["--no-warnings", join(root, "scripts", "acceptance", "mate-expenses.mjs"), workspace, acceptanceDir], { stdio: "inherit", timeout: 40 * 60_000 });
} catch (e) {
  console.error(`acceptance did not finish: ${e.message}`);
}
const acceptance = existsSync(join(acceptanceDir, "acceptance.json")) ? JSON.parse(readFileSync(join(acceptanceDir, "acceptance.json"), "utf8")) : null;

const sources = (dir = "") => readdirSync(join(workspace, dir), { withFileTypes: true }).flatMap((e) => (e.name.startsWith(".") || e.name === "__pycache__" ? [] : e.isDirectory() ? sources(join(dir, e.name)) : [join(dir, e.name)]));
const files = sources().filter((f) => !/\.(db|sqlite3?)$/.test(f));
// Authorship: a file is the model's when its final content is what an agent wrote last.
const last = new Map(versions.map((v) => [v.path, v]));
const authorship = files.map((path) => ({ path, lines: readFileSync(join(workspace, path), "utf8").split("\n").length - 1, lastWriter: last.get(path)?.agent ?? (templateFiles.includes(path) ? "project wizard template" : null), matchesAgentOutput: last.get(path)?.content === readFileSync(join(workspace, path), "utf8") }));
const requirements = detail.run.summary.requirements;
const result = {
  project: workspace, runId: res.runId, model, quantization: info?.quantization ?? null, implementation: version, implementationUnchanged: implementation() === version,
  commit: process.env.MATE_COMMIT ?? null, startedAt: new Date(started).toISOString(), endedAt: new Date().toISOString(), durationSeconds: Math.round((Date.now() - started) / 1000),
  status: detail.run.status, reason: detail.run.reason, detail: detail.run.summary.detail,
  inputTokens: detail.usage.total.inputTokens, outputTokens: detail.usage.total.outputTokens, inferenceRequests: detail.usage.total.requests, tokensPerSecond: detail.usage.total.tokensPerSecond,
  usageByAgent: detail.usage.byAgent, toolCalls: store.toolCount(res.runId), agents: [...new Set(transcript.map((t) => t.agent))], tasks: detail.tasks.length,
  corrections: detail.run.summary.corrections, requirementCoverage: `${requirements.filter((r) => r.status === "passed").length}/${requirements.length}`,
  files: files.length, linesOfCode: authorship.filter((f) => /\.(py|html|css|js)$/.test(f.path)).reduce((n, f) => n + f.lines, 0), authorship,
  humanInterventions: interventions, claudeInterventionsInProduct: authorship.filter((f) => !f.matchesAgentOutput && f.lastWriter !== "project wizard template").length,
  acceptance: acceptance && { suite: acceptance.suite, passed: acceptance.passed, failed: acceptance.failed },
  falsePositive: detail.run.status === "completed" && (!acceptance || acceptance.failed > 0),
  resources,
};
save(out, "result.json", result);
console.log(JSON.stringify({ ...result, usageByAgent: undefined, authorship: undefined }, null, 2));
process.exit(0);
