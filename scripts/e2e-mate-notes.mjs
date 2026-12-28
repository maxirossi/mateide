// MateNotes: the whole application is written by the local model through the engine, with thermal protection on.
//   node scripts/e2e-mate-notes.mjs [--model qwen2.5-coder:7b] [--parent <dir>]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Engine } from "../src/autonomous/engine.ts";
import { OllamaProvider } from "../src/autonomous/ollama.ts";
import { LinuxSandbox } from "../src/autonomous/sandbox.ts";
import { Store } from "../src/autonomous/store.ts";
import { systemThermal } from "../src/autonomous/thermal.ts";
import { workspaceId } from "../src/autonomous/workspace.ts";
import { acceptNotes } from "./acceptance/mate-notes.mjs";
import { exportDatabase, recordingProvider, sampler, save } from "./lib/evidence.mjs";

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const root = new URL("..", import.meta.url).pathname;
const model = option("model", "qwen2.5-coder:7b");
const parent = option("parent", join(root, ".."));
const prompt = readFileSync(join(root, "scripts", "acceptance", "mate-notes-prompt.txt"), "utf8").trim();
const out = join(root, "artifacts", "autonomous-experiment", "16-mate-notes", `attempt-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`);
const data = join(out, "data");
mkdirSync(data, { recursive: true });

const thermal = systemThermal();
if (!thermal) throw new Error("No CPU temperature sensor: the run is not started without thermal protection.");
const sandbox = new LinuxSandbox();
const isolation = await sandbox.probe();
if (!isolation.ok) throw new Error(isolation.error);
const ollama = new OllamaProvider();
await ollama.assertLocalModel(model);

let workspace = join(parent, "mate-notes");
for (let n = 2; existsSync(workspace); n++) workspace = join(parent, `mate-notes-${n}`);
mkdirSync(workspace);

const transcript = [];
const events = [];
let interventions = 0;
const store = new Store(join(data, "ai.sqlite"));
const flush = () => {
  save(out, "events.json", events);
  save(out, "transcript.json", transcript);
};
const engine = new Engine({
  store, provider: recordingProvider(ollama, transcript), sandbox, thermal, dataDir: data,
  onEvent: (e) => {
    events.push(e);
    if (e.type === "permission.requested") {
      interventions++;
      setImmediate(() => engine.decide(e.data.requestId, "allow_run"));
    }
    if (e.type === "thermal.critical") try { execFileSync("notify-send", ["-u", "critical", "MateIDE", `CPU a ${e.data.temperature} °C: experimento detenido`]); } catch { /* no desktop */ }
    if (!e.type.startsWith("tool.") && e.type !== "usage.updated") console.log(`${e.timestamp.slice(11, 19)} ${e.type} ${e.agentId ?? ""} ${e.data.temperature ?? String(e.data.detail ?? e.data.title ?? e.data.rootCauseFile ?? "").split("\n")[0].slice(0, 150)}`);
    flush();
  },
});
for (const agent of ["mate-developer", "mate-backend", "mate-frontend", "mate-database", "mate-documentation", "mate-planner", "mate-architect", "mate-qa", "mate-reviewer", "mate-debugger"]) {
  engine.permissions.decide({ workspaceId: workspaceId(workspace), agentId: agent, capability: "filesystem.read", resourceScope: workspace, runId: "" }, "allow_workspace");
}

const started = Date.now();
const load = sampler();
const res = engine.start({ prompt, workspace, model });
if (!res.ok) throw new Error(res.error);
process.on("SIGINT", () => engine.cancel(res.runId));
await engine.wait();
const detail = engine.detail(res.runId);
const resources = load.stop();
flush();
save(out, "database.json", exportDatabase(store.db));
const acceptance = await acceptNotes(workspace).catch((e) => ({ passed: 0, failed: 1, checks: {}, error: e.message }));
const temperatures = events.filter((e) => e.type === "thermal.sample").map((e) => e.data.temperature);
const result = {
  project: workspace, model, status: detail.run.status, reason: detail.run.reason, detail: detail.run.summary.detail, durationSeconds: Math.round((Date.now() - started) / 1000),
  corrections: detail.run.summary.corrections, inferences: detail.usage.total.requests, inputTokens: detail.usage.total.inputTokens, outputTokens: detail.usage.total.outputTokens, tokensPerSecond: detail.usage.total.tokensPerSecond,
  cpuTemperature: { samples: temperatures.length, max: temperatures.length ? Math.max(...temperatures) : null }, humanInterventions: interventions,
  acceptance, falsePositive: detail.run.status === "completed" && acceptance.failed > 0, resources,
};
writeFileSync(join(out, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify({ ...result, resources: undefined }, null, 2));
process.exit(0);
