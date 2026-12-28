// Milestone 0.5 experiment: the same request, acceptance and rules for every variant. Nothing runs without --run.
//   A  node scripts/experiment-matenotes.mjs claude  --run --authorize-external
//   B  node scripts/experiment-matenotes.mjs ollama  --run [--model qwen2.5-coder:7b]
//   C  node scripts/experiment-matenotes.mjs single  --run --authorize-external   (one agent, no orchestration)
// Claude variants also need the billing confirmation made in MateIDE: pass its file with --billing <userData>/billing/claude.json.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureClaudeBilling } from "../src/billing/claudeBillingPolicy.ts";
import { Engine } from "../src/autonomous/engine.ts";
import { OllamaProvider } from "../src/autonomous/ollama.ts";
import { ClaudeCodeProvider, finalEvent, WRITE_TOOLS } from "../src/autonomous/providers/claude-cli.ts";
import { LinuxSandbox } from "../src/autonomous/sandbox.ts";
import { Store } from "../src/autonomous/store.ts";
import { systemThermal } from "../src/autonomous/thermal.ts";
import { workspaceId } from "../src/autonomous/workspace.ts";
import { acceptNotes } from "./acceptance/mate-notes.mjs";

const args = process.argv.slice(2);
const variant = args[0];
const option = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const root = new URL("..", import.meta.url).pathname;
const prompt = readFileSync(join(root, "scripts", "acceptance", "mate-notes-05-prompt.txt"), "utf8").trim();
const external = variant === "claude" || variant === "single";
const model = option("model", external ? "default" : "qwen2.5-coder:7b");
const billing = option("billing", "");

if (!["claude", "ollama", "single"].includes(variant)) {
  console.error("Usage: experiment-matenotes.mjs claude|ollama|single [--run] [--authorize-external] [--billing <file>] [--model M]");
  process.exit(2);
}
if (!args.includes("--run")) {
  console.log(`Variant ${variant}, model ${model}${external ? ", EXTERNAL provider" : ", local"}.\nAdd --run${external ? " --authorize-external --billing <file>" : ""} to execute.\n\n${prompt}`);
  process.exit(0);
}
if (external && (!args.includes("--authorize-external") || !billing)) {
  console.error("An external provider needs --authorize-external and --billing <file>.");
  process.exit(2);
}

if (external) configureClaudeBilling({ file: billing });

const thermal = systemThermal();
if (!thermal) throw new Error("No CPU temperature sensor: the run is not started without thermal protection.");
const sandbox = new LinuxSandbox();
const isolation = await sandbox.probe();
if (!isolation.ok) throw new Error(isolation.error);

const out = join(root, "artifacts", "autonomous-experiment", "17-multi-provider", `${variant}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`);
const data = join(out, "data");
mkdirSync(data, { recursive: true });
const workspace = mkdtempSync(join(tmpdir(), "mate-notes-ws-")); // always clean, outside any repository
const events = [];
const started = Date.now();
const controller = new AbortController();
let outcome;

if (variant === "single") {
  const claude = new ClaudeCodeProvider();
  await claude.assertLocalModel(model);
  const stop = thermal.watch((r) => r.level === "stop" && controller.abort());
  process.on("SIGINT", () => controller.abort());
  try {
    const done = await finalEvent(claude.execute({ runId: "control", taskId: null, agentId: "single-agent", attemptId: null, cwd: workspace, system: "Python 3 standard library only. Work in the current folder.", prompt, model, tools: WRITE_TOOLS, maxTurns: 60 }, controller.signal), (e) => events.push(e), controller.signal);
    outcome = { status: "provider_finished", usage: done.payload.usage };
  } catch (e) {
    outcome = { status: "provider_failed", reason: controller.signal.aborted ? "cancelled_or_thermal" : e.message };
  } finally {
    stop();
  }
} else {
  const store = new Store(join(data, "ai.sqlite"));
  const engine = new Engine({
    store, provider: new OllamaProvider(), providers: { "claude-code": new ClaudeCodeProvider() }, authorized: () => external, sandbox, thermal, dataDir: data,
    onEvent: (e) => {
      events.push(e);
      // The person started this experiment with --run: its own workspace is granted for this run only.
      if (e.type === "permission.requested") setImmediate(() => engine.decide(e.data.requestId, "allow_run"));
      if (!e.type.startsWith("tool.") && e.type !== "usage.updated") console.log(`${e.timestamp.slice(11, 19)} ${e.type} ${e.agentId ?? ""} ${String(e.data.temperature ?? e.data.detail ?? e.data.title ?? "").split("\n")[0].slice(0, 150)}`);
    },
  });
  for (const agent of ["mate-developer", "mate-backend", "mate-frontend", "mate-database", "mate-documentation", "mate-planner", "mate-architect", "mate-qa", "mate-reviewer", "mate-debugger"]) {
    engine.permissions.decide({ workspaceId: workspaceId(workspace), agentId: agent, capability: "filesystem.read", resourceScope: workspace, runId: "" }, "allow_workspace");
  }
  const res = engine.start({ prompt, workspace, model, provider: external ? "claude-code" : "ollama" });
  if (!res.ok) throw new Error(res.error);
  process.on("SIGINT", () => engine.cancel(res.runId));
  await engine.wait();
  const detail = engine.detail(res.runId);
  outcome = { status: detail.run.status, reason: detail.run.reason, corrections: detail.run.summary.corrections, usage: detail.usage.total };
}

const acceptance = await acceptNotes(workspace, { edit: true }).catch((e) => ({ passed: 0, failed: 1, checks: {}, error: e.message }));
const result = { variant, model, workspace, durationSeconds: Math.round((Date.now() - started) / 1000), outcome, acceptance };
writeFileSync(join(out, "events.json"), JSON.stringify(events, null, 2));
writeFileSync(join(out, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
process.exit(0);
